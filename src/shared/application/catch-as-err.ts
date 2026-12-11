import { err, type Result } from '#src/shared/domain/result.js';

/**
 * Runs `work` and turns one expected thrown error back into a result. Repositories throw domain
 * errors for unique violations (they surface at commit, outside the work's own control flow);
 * anything else keeps propagating.
 */
export async function catchAsErr<T, E, X>(
  expected: abstract new (...args: never[]) => X,
  work: () => Promise<Result<T, E>>,
): Promise<Result<T, E | X>> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof expected) return err(error);
    throw error;
  }
}
