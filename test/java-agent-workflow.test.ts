/**
 * The Java agent workflow's jobs: which ones each trigger asks for. GitHub's macOS runners are
 * scarce, so pull requests ask for none, and the nightly run's 4 (one attacher) run one at a time.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Event = 'pull_request' | 'schedule' | 'workflow_dispatch';

interface Step {
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  'continue-on-error'?: boolean;
  'timeout-minutes'?: number;
}

interface Job {
  name: string;
  if?: string;
  'runs-on': string;
  'timeout-minutes'?: number;
  'continue-on-error'?: unknown;
  strategy: { 'fail-fast'?: boolean; 'max-parallel'?: number; matrix: Record<string, unknown> };
  steps: Step[];
}

const workflow = parse(
  readFileSync(path.join(import.meta.dirname, '..', '.github', 'workflows', 'java-agent.yml'), 'utf8'),
) as {
  on: Record<string, unknown> & { pull_request: { paths: string[] } };
  jobs: { versions: Job; macos: Job };
};
const { versions, macos } = workflow.jobs;
const steps = versions.steps;
const SUITES = ['core', 'apache', 'jetty', 'netty'];

/**
 * A matrix value of the form the workflow uses, for one trigger:
 * `${{ fromJSON(github.event_name == 'pull_request' && '<json>' || '<json>') }}`. Fails on any other
 * form, so a change to the workflow can't slip past these tests.
 */
function valueFor(expression: unknown, event: Event): string[] {
  const match =
    /^\$\{\{\s*fromJSON\(github\.event_name == 'pull_request'\s*&&\s*'(\[[^']*\])'\s*\|\|\s*'(\[[^']*\])'\)\s*\}\}$/.exec(
      String(expression).trim(),
    );
  if (!match) throw new Error(`unexpected matrix value: ${String(expression)}`);
  return JSON.parse(event === 'pull_request' ? match[1]! : match[2]!) as string[];
}

describe('the Java agent workflow’s jobs', () => {
  it('runs every suite on Linux and Windows, and nowhere else, in the versions job', () => {
    // No other matrix keys, such as an include that could add macOS jobs back.
    expect(Object.keys(versions.strategy.matrix).sort()).toEqual(['attacher', 'os', 'suite']);
    expect(versions.strategy.matrix.os).toEqual(['ubuntu-latest', 'windows-latest']);
    expect(versions.strategy.matrix.suite).toEqual(SUITES);
    expect(versions['runs-on']).toBe('${{ matrix.os }}');
    expect(versions.if).toBeUndefined();
  });

  it('tries one attacher there on a pull request, and every attacher nightly and by hand', () => {
    const { attacher } = versions.strategy.matrix;
    expect(valueFor(attacher, 'pull_request')).toEqual(['21']);
    expect(valueFor(attacher, 'schedule')).toEqual(['17', '21', '25']);
    expect(valueFor(attacher, 'workflow_dispatch')).toEqual(['17', '21', '25']);
  });

  it('asks for no macOS runner on a pull request', () => {
    expect(macos.if).toBe("github.event_name != 'pull_request'");
    // No third job that could ask for one.
    expect(Object.keys(workflow.jobs).sort()).toEqual(['macos', 'versions']);
  });

  it('runs every suite on macOS with one attacher, one job at a time', () => {
    expect(macos['runs-on']).toBe('macos-latest');
    // JDK 17: the oldest Wirescry supports on macOS, and not the JDK that builds.
    expect(macos.strategy.matrix).toEqual({ attacher: ['17'], suite: SUITES });
    expect(macos.strategy['max-parallel']).toBe(1);
  });

  it('goes on to the next macOS job when one never gets a runner, and still fails the run', () => {
    expect(macos.strategy['fail-fast']).toBe(false);
    expect(macos['continue-on-error']).toBeUndefined();
  });

  it('runs the same steps on macOS as on Linux and Windows, with the same time limit', () => {
    expect(macos.steps).toEqual(steps);
    expect(macos['timeout-minutes']).toBe(versions['timeout-minutes']);
  });

  it('doesn’t hold Linux and Windows to one at a time', () => {
    expect(versions.strategy['max-parallel']).toBeUndefined();
  });

  it('still runs nightly and by hand, so macOS is covered every day', () => {
    expect(workflow.on).toHaveProperty('schedule');
    expect(workflow.on).toHaveProperty('workflow_dispatch');
  });

  it('fails on a matrix value of a form it doesn’t know, rather than passing', () => {
    expect(() => valueFor('[17, 21]', 'pull_request')).toThrow(/unexpected matrix value/);
  });
});

describe('reading the JDKs once before the tests, on Windows', () => {
  const index = (test: (step: Step) => boolean) => steps.findIndex(test);
  const warm = (step: Step) => step.run === 'node scripts/warm-jdks.mjs';
  const tests = (step: Step) => /^npx vitest run /.test(step.run ?? '');

  it('runs the script once, on Windows only, after the JDKs are found and before the tests', () => {
    expect(steps.filter(warm)).toHaveLength(1);
    const step = steps.find(warm)!;
    expect(step.if).toBe("runner.os == 'Windows'");
    const found = index((s) => s.name === 'Find the JDKs');
    expect(found).toBeGreaterThanOrEqual(0);
    expect(index(warm)).toBe(found + 1);
    expect(index(tests)).toBe(index(warm) + 1);
  });

  it('never fails the job, and is cut off rather than holding it up', () => {
    const step = steps.find(warm)!;
    expect(step['continue-on-error']).toBe(true);
    expect(step['timeout-minutes']).toBeGreaterThan(0);
    expect(step['timeout-minutes']).toBeLessThanOrEqual(15);
  });

  it('lets only the warming step fail without failing the job: the tests still can', () => {
    expect(steps.filter((s) => s['continue-on-error'] !== undefined)).toEqual([steps.find(warm)]);
    expect(steps.find(tests)).toBeDefined();
  });

  it('runs on a pull request that changes the script', () => {
    expect(workflow.on.pull_request.paths).toContain('scripts/warm-jdks.mjs');
  });
});
