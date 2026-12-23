// Runs the real `run:` scripts of .github/workflows/release.yml, in order, with stub commands on PATH.
// The stubs follow Forge CLI 16: an encrypted value given as an argument is refused, and a major version
// change is refused unless it is approved. No network, no credentials, nothing is deployed.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
}

const ROOT = resolve(__dirname, '../..');
const TAG = 'v9.9.9';
const SECRET = 'dummy-shared-secret';
const job = parse(readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')).jobs.release as {
  env: Record<string, string>;
  steps: Step[];
};

const FORGE_STUB = `#!/bin/bash
echo "forge $*" >> "$CALLS"
case "$1 $2" in
  "variables set")
    if [[ " $* " == *" --encrypt "* && "$4" != --* ]]; then
      echo "Error: The value of an encrypted variable can't be passed as an argument." >&2; exit 1
    fi
    cat > "$STDIN_FILE" ;;
  lint*|deploy*)
    if [ -n "$MAJOR_CHANGE" ] && [[ " $* " != *" --approve MAJOR_VERSION_RULE"* ]]; then exit 1; fi ;;
esac
`;
const PNPM_STUB = `#!/bin/bash
if [ "$1" = "forge:deploy:prod" ]; then shift; exec forge deploy -e production --non-interactive "$@"; fi
echo "pnpm $*" >> "$CALLS"
`;
const RECORD_STUB = (name: string) => `#!/bin/bash\necho "${name} $*" >> "$CALLS"\n`;

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function runRelease({ majorChange = false, approvedTag = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'release-workflow-'));
  dirs.push(dir);
  const stubs = { forge: FORGE_STUB, pnpm: PNPM_STUB, npm: RECORD_STUB('npm'), npx: RECORD_STUB('npx') };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), 0o755);
  }
  const callsFile = join(dir, 'calls');
  const stdinFile = join(dir, 'stdin');
  const outputFile = join(dir, 'output');
  writeFileSync(callsFile, '');

  const outputs: Record<string, Record<string, string>> = {};
  const secrets = new Proxy({}, { get: (_, name) => (name === 'CONTROL_SHARED_SECRET' ? SECRET : 'set') });
  const context = {
    secrets,
    vars: { FORGE_MAJOR_APPROVED_TAG: approvedTag },
    github: { event: { release: { tag_name: TAG } } },
    steps: new Proxy({}, { get: (_, id) => ({ outputs: outputs[String(id)] ?? {} }) }),
  };
  // The expressions in this workflow use only ==, && and ||, which mean the same in JavaScript.
  const evaluate = (expression: string) =>
    new Function(...Object.keys(context), `return (${expression})`)(...Object.values(context));
  const expand = (env: Record<string, string> = {}) =>
    Object.fromEntries(
      Object.entries(env).map(([key, value]) => [
        key,
        String(value).replace(/\$\{\{(.+?)\}\}/g, (_, expression) => String(evaluate(expression))),
      ]),
    );

  let failedStep: string | undefined;
  for (const step of job.steps) {
    if (!step.run || (step.if && !evaluate(step.if))) continue;
    writeFileSync(outputFile, '');
    const result = spawnSync('bash', ['-e', '-c', step.run], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        CALLS: callsFile,
        STDIN_FILE: stdinFile,
        GITHUB_OUTPUT: outputFile,
        MAJOR_CHANGE: majorChange ? '1' : '',
        ...expand(job.env),
        ...expand(step.env),
      },
    });
    if (result.status !== 0) {
      failedStep = step.name;
      break;
    }
    if (step.id) {
      outputs[step.id] = Object.fromEntries(
        readFileSync(outputFile, 'utf8').trim().split('\n').map((line) => line.split('=') as [string, string]),
      );
    }
  }
  const calls = readFileSync(callsFile, 'utf8').trim().split('\n');
  return {
    calls,
    failedStep,
    storedSecret: existsSync(stdinFile) ? readFileSync(stdinFile, 'utf8') : undefined,
    deploys: calls.filter((call) => /^(npx wrangler|forge) deploy/.test(call)),
  };
}

describe('release.yml', () => {
  it('finishes, and passes the shared secret on stdin only', () => {
    const { calls, failedStep, storedSecret } = runRelease();
    expect(failedStep).toBeUndefined();
    expect(storedSecret).toBe(SECRET);
    expect(calls.join('\n')).not.toContain(SECRET);
  });

  it('installs one exact Forge CLI version', () => {
    expect(runRelease().calls.find((call) => call.startsWith('npm install'))).toMatch(/@forge\/cli@\d+\.\d+\.\d+$/);
  });

  it('runs every Forge step that can fail early before the first deploy', () => {
    const { calls, deploys } = runRelease();
    const firstDeploy = calls.indexOf(deploys[0]!);
    const lint = calls.findIndex((call) => call.startsWith('forge lint -e production'));
    const variable = calls.findIndex((call) => call.startsWith('forge variables set'));
    expect(lint).toBeGreaterThan(-1);
    expect(lint).toBeLessThan(firstDeploy);
    expect(variable).toBeLessThan(firstDeploy);
    expect(deploys).toHaveLength(3);
  });

  it('stops before any deploy when the release is a major version', () => {
    const { deploys, failedStep } = runRelease({ majorChange: true });
    expect(failedStep).toBe('Check the Forge release');
    expect(deploys).toEqual([]);
  });

  it('accepts a major version approved for this tag', () => {
    const { deploys, failedStep } = runRelease({ majorChange: true, approvedTag: TAG });
    expect(failedStep).toBeUndefined();
    expect(deploys).toHaveLength(3);
  });

  it('does not reuse the approval of another tag', () => {
    expect(runRelease({ majorChange: true, approvedTag: 'v9.9.8' }).deploys).toEqual([]);
  });
});
