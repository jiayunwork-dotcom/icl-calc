import {
  TEST_COMMIT_FULL,
  TEST_VERSION,
  makeReleaseId,
  resolveCommitSha,
  resolveVersion,
  shortCommit
} from './release-id';

describe('release identity', () => {
  const originalAppVersion = process.env.APP_VERSION;
  const originalSha = process.env.GITHUB_SHA;

  afterEach(() => {
    if (originalAppVersion === undefined) {
      delete process.env.APP_VERSION;
    } else {
      process.env.APP_VERSION = originalAppVersion;
    }
    if (originalSha === undefined) {
      delete process.env.GITHUB_SHA;
    } else {
      process.env.GITHUB_SHA = originalSha;
    }
  });

  it('pins both values in test mode regardless of the environment', () => {
    process.env.APP_VERSION = '9.9.9';
    process.env.GITHUB_SHA = 'ffffffffffffffffffffffffffffffffffffffff';
    expect(resolveVersion('test', '1.0.0')).toBe(TEST_VERSION);
    expect(resolveCommitSha('test')).toBe(TEST_COMMIT_FULL);
  });

  it('takes APP_VERSION before the package fallback outside test mode', () => {
    process.env.APP_VERSION = '2.3.4';
    expect(resolveVersion('production', '1.0.0')).toBe('2.3.4');
    delete process.env.APP_VERSION;
    expect(resolveVersion('production', '1.0.0')).toBe('1.0.0');
  });

  it('never returns the test pin for a non-test mode even with no env', () => {
    delete process.env.APP_VERSION;
    expect(resolveVersion('development', '7.7.7')).toBe('7.7.7');
  });

  it('uses the full GITHUB_SHA outside test mode and falls back to dev', () => {
    process.env.GITHUB_SHA = 'abcdef012345678901234567890123456789abcd';
    expect(resolveCommitSha('production')).toBe(
      'abcdef012345678901234567890123456789abcd'
    );
    delete process.env.GITHUB_SHA;
    expect(resolveCommitSha('production')).toBe('dev');
  });

  it('shortens a full sha to seven characters but leaves dev alone', () => {
    expect(shortCommit('abcdef0123456789')).toBe('abcdef0');
    expect(shortCommit('dev')).toBe('dev');
  });

  it('builds the release id from the FULL sha so colliding short shas stay distinct', () => {
    const shaA = 'abcdef0111111111111111111111111111111111';
    const shaB = 'abcdef0222222222222222222222222222222222';
    expect(shortCommit(shaA)).toBe(shortCommit(shaB));
    expect(makeReleaseId('1.9.9', shaA)).not.toBe(makeReleaseId('1.9.9', shaB));
    expect(makeReleaseId('1.9.9', shaA)).toBe(
      '1.9.9+abcdef0111111111111111111111111111111111'
    );
  });
});
