// `pnpm deploy:check`: render every Kustomize overlay and validate it without a cluster.
//   1. kubectl kustomize (bundled Kustomize)
//   2. kubeconform: Kubernetes + CRD schemas (CloudNativePG, Prometheus Operator)
//   3. promtool: alert rule syntax + rule unit tests (deploy/k8s/tests/alerts.test.yaml)
//   4. envoy --mode validate on the gateway config
//   5. policy assertions below (probes, resources, non-root, rollout safety, no secrets, pins)
// Needs Docker; the first run pulls the pinned tool images and the CRD schemas.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const KUBECONFORM = 'ghcr.io/yannh/kubeconform:v0.6.7';
const PROMETHEUS = 'prom/prometheus:v3.5.0';
const YQ = 'mikefarah/yq:4.44.3';
const ENVOY = 'envoyproxy/envoy:v1.39.6';
const OVERLAYS = ['dev', 'prod'];
const CRD_SCHEMAS =
  'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json';

const work = mkdtempSync(join(tmpdir(), 'deploy-check-'));
const repo = resolve('.');
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
const docker = (image, args, { entrypoint, mounts = [] } = {}) =>
  run('docker', [
    'run',
    '--rm',
    ...(entrypoint ? ['--entrypoint', entrypoint] : []),
    ...mounts.flatMap((m) => ['-v', m]),
    image,
    ...args,
  ]);

const failures = [];
const fail = (overlay, message) => failures.push(`[${overlay}] ${message}`);

for (const overlay of OVERLAYS) {
  const rendered = run('kubectl', ['kustomize', `deploy/k8s/overlays/${overlay}`]);
  const file = join(work, `${overlay}.yaml`);
  writeFileSync(file, rendered);
  process.stdout.write(`\n== ${overlay}: rendered ${rendered.split('\n---').length} objects\n`);

  process.stdout.write(
    docker(
      KUBECONFORM,
      [
        '-strict',
        '-summary',
        '-kubernetes-version',
        '1.31.0',
        '-schema-location',
        'default',
        '-schema-location',
        CRD_SCHEMAS,
        `/m/${overlay}.yaml`,
      ],
      { mounts: [`${work}:/m:ro`] },
    ),
  );

  const docs = docker(YQ, ['-o=json', '-I=0', '.', `/m/${overlay}.yaml`], {
    mounts: [`${work}:/m:ro`],
  })
    .split('\n')
    .filter((line) => line.trim().startsWith('{'))
    .map((line) => JSON.parse(line));
  checkPolicy(overlay, docs);

  const rules = docs.filter((d) => d.kind === 'PrometheusRule');
  if (rules.length !== 1) fail(overlay, `expected 1 PrometheusRule, found ${rules.length}`);
  else {
    writeFileSync(join(work, `${overlay}.rules.json`), JSON.stringify(rules[0].spec));
    const promtool = (args) =>
      docker(PROMETHEUS, args, {
        entrypoint: 'promtool',
        mounts: [`${work}:/m`, `${repo}/deploy/k8s/tests:/t:ro`],
      });
    // promtool reads YAML; JSON is valid YAML
    process.stdout.write(promtool(['check', 'rules', `/m/${overlay}.rules.json`]));
    writeFileSync(join(work, 'rules.json'), JSON.stringify(rules[0].spec));
    process.stdout.write(promtool(['test', 'rules', '/t/alerts.test.yaml']));
  }

  const envoyConfig = docs.find(
    (d) => d.kind === 'ConfigMap' && d.metadata.name.startsWith('envoy-config'),
  );
  if (!envoyConfig) fail(overlay, 'no envoy-config ConfigMap');
  else {
    writeFileSync(join(work, 'envoy.yaml'), envoyConfig.data['envoy.yaml']);
    docker(ENVOY, ['--mode', 'validate', '-c', '/m/envoy.yaml'], {
      entrypoint: 'envoy',
      mounts: [`${work}:/m:ro`],
    });
    process.stdout.write('envoy config: OK\n');
  }
}

if (failures.length > 0) {
  process.stderr.write(`\nPolicy violations:\n${failures.map((f) => `  - ${f}`).join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write('\nPolicy: OK\n');
}

function podSpecOf(doc) {
  if (['Deployment', 'StatefulSet'].includes(doc.kind)) return doc.spec.template.spec;
  if (doc.kind === 'Job') return doc.spec.template.spec;
  return undefined;
}

function checkPolicy(overlay, docs) {
  const prod = overlay === 'prod';
  for (const doc of docs) {
    const name = `${doc.kind}/${doc.metadata?.name}`;
    if (doc.kind === 'Secret' && (doc.data || doc.stringData))
      fail(overlay, `${name}: secrets must come from the secret manager, not the repo`);
    const pod = podSpecOf(doc);
    if (!pod) continue;
    const podUser = pod.securityContext ?? {};
    for (const c of pod.containers) {
      const where = `${name} container ${c.name}`;
      const image = c.image ?? '';
      if (!/:[\w.-]+$/.test(image) || image.endsWith(':latest'))
        fail(overlay, `${where}: image must be pinned (got ${image})`);
      const r = c.resources ?? {};
      for (const kind of ['requests', 'limits'])
        for (const res of ['cpu', 'memory'])
          if (!r[kind]?.[res]) fail(overlay, `${where}: missing resources.${kind}.${res}`);
      const sc = c.securityContext ?? {};
      if (!(sc.runAsNonRoot ?? podUser.runAsNonRoot))
        fail(overlay, `${where}: must run as non-root`);
      if (sc.readOnlyRootFilesystem !== true)
        fail(overlay, `${where}: readOnlyRootFilesystem must be true`);
      if (!(sc.capabilities?.drop ?? []).includes('ALL'))
        fail(overlay, `${where}: must drop ALL capabilities`);
      if (sc.allowPrivilegeEscalation !== false)
        fail(overlay, `${where}: allowPrivilegeEscalation must be false`);
      if (doc.kind !== 'Job' && (!c.livenessProbe || !c.readinessProbe))
        fail(overlay, `${where}: needs liveness and readiness probes`);
    }
    if (prod && doc.kind === 'Deployment') {
      const ru = doc.spec.strategy?.rollingUpdate;
      if (doc.spec.strategy?.type !== 'RollingUpdate' || ru?.maxUnavailable !== 0)
        fail(overlay, `${name}: rollingUpdate.maxUnavailable must be 0`);
    }
    if (prod && ['Deployment', 'StatefulSet'].includes(doc.kind)) {
      const zone = (pod.topologySpreadConstraints ?? []).some(
        (t) => t.topologyKey === 'topology.kubernetes.io/zone' && t.whenUnsatisfiable === 'DoNotSchedule',
      );
      if (!zone) fail(overlay, `${name}: needs a zone topologySpreadConstraint`);
      const pdb = docs.some(
        (d) =>
          d.kind === 'PodDisruptionBudget' &&
          Object.entries(d.spec.selector?.matchLabels ?? {}).every(
            ([k, v]) => doc.spec.selector?.matchLabels?.[k] === v,
          ),
      );
      if (!pdb) fail(overlay, `${name}: needs a PodDisruptionBudget`);
    }
  }
  if (prod && !docs.some((d) => d.kind === 'HorizontalPodAutoscaler' && d.spec.scaleTargetRef.name === 'auth-login'))
    fail(overlay, 'auth-login needs an HPA');
}
