import { err, ok } from '#src/shared/domain/result.js';
import { catchAsErr } from './catch-as-err.js';

class ExpectedError extends Error {}
class OtherError extends Error {}

describe('catchAsErr', () => {
  it('passes the work result through', async () => {
    await expect(
      catchAsErr(ExpectedError, () => Promise.resolve(ok(1))),
    ).resolves.toEqual(ok(1));
  });

  it('turns the expected thrown error into an err', async () => {
    const error = new ExpectedError();
    await expect(
      catchAsErr(ExpectedError, () => Promise.reject(error)),
    ).resolves.toEqual(err(error));
  });

  it('rethrows any other error', async () => {
    const error = new OtherError();
    await expect(
      catchAsErr(ExpectedError, () => Promise.reject(error)),
    ).rejects.toBe(error);
  });
});
