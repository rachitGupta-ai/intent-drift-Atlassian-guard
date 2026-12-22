/**
 * Offline evaluation harness entry point (`npm run eval`) — Req 20.2, 20.3, 20.4, 20.6.
 *
 * ```
 * npm run eval                       # app vs three baselines
 * npm run eval -- --ablation         # and each component, then the authorship adjuster, disabled
 * npm run eval -- --dataset v1       # a specific dataset version
 * npm run eval -- --no-write         # print only, leave eval/results/ alone
 * ```
 *
 * No deployed Forge environment and no LLM credits: the Criteria_Coverage score comes from the
 * recorded fixtures through the STUB provider, and the Teamwork Graph facts come from the dataset
 * (Req 20.4, 20.6). The measurement lives in `harness.ts`; this file parses six flags, prints, and
 * chooses an exit code.
 *
 * ## What is printed, and what is written
 *
 * The console gets the Markdown report plus the two things that must *not* reach the artifacts: a
 * wall-clock duration and the module-cache check. A results file carrying a duration could not be
 * byte-identical across runs, which is exactly what Req 20.5 asks of it — so timings are printed
 * and never recorded. See `report.ts`.
 *
 * ## Exit codes
 *
 * `0` on a completed run, whatever the numbers say. A disagreement between the app and a case's
 * designed action is a *finding* the report names, not a failed build: the dataset is a
 * measurement instrument, and an instrument that fails CI when it reads something unexpected
 * stops being one. `1` is reserved for a run that could not be made — a missing dataset, an
 * invalid configuration, a `@forge/*` module in the require cache (Req 20.6), an unreadable flag.
 */

import {
  DEFAULT_RESULTS_DIRECTORY,
  loadedForgeModules,
  resultsBasename,
  runEvaluation,
  writeResults,
} from './harness';
import { DATASET_VERSIONS, type DatasetVersion } from './dataset/types';

/* -------------------------------------------------------------------------- */
/* Flags                                                                      */
/* -------------------------------------------------------------------------- */

export interface CliOptions {
  readonly version?: DatasetVersion;
  readonly ablation: boolean;
  readonly outDirectory: string;
  readonly write: boolean;
  readonly help: boolean;
}

export const USAGE = [
  'Usage: npm run eval -- [options]',
  '',
  '  --ablation            also run with each scoring component, then the authorship',
  '                        adjuster, disabled in turn (Req 20.3)',
  `  --dataset <version>   dataset version to replay (${DATASET_VERSIONS.join(', ')})`,
  `  --out <directory>     where to write results (default ${DEFAULT_RESULTS_DIRECTORY})`,
  '  --no-write            print the report without writing any file',
  '  --help                print this and exit',
].join('\n');

const isDatasetVersion = (value: string): value is DatasetVersion =>
  (DATASET_VERSIONS as readonly string[]).includes(value);

/**
 * Reads the flags, accepting both `--dataset v1` and `--dataset=v1`.
 *
 * An unknown flag or a missing value throws rather than being ignored. A harness run is cheap to
 * repeat and expensive to misread: silently ignoring `--ablations` would print a report with no
 * ablation section and leave the reader to conclude the variants all scored identically.
 */
export const parseArgs = (argv: readonly string[]): CliOptions => {
  let version: DatasetVersion | undefined;
  let ablation = false;
  let outDirectory = DEFAULT_RESULTS_DIRECTORY;
  let write = true;
  let help = false;

  const valueOf = (flag: string, inline: string | undefined, index: number): [string, number] => {
    if (inline !== undefined && inline.length > 0) {
      return [inline, index];
    }

    const next = argv[index + 1];

    if (next === undefined || next.startsWith('--')) {
      throw new Error(`${flag} needs a value\n\n${USAGE}`);
    }

    return [next, index + 1];
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? '';
    const separator = argument.indexOf('=');
    const flag = separator === -1 ? argument : argument.slice(0, separator);
    const inline = separator === -1 ? undefined : argument.slice(separator + 1);

    switch (flag) {
      case '--ablation':
        ablation = true;
        break;

      case '--dataset': {
        const [value, consumed] = valueOf(flag, inline, index);

        if (!isDatasetVersion(value)) {
          throw new Error(
            `unknown dataset version '${value}'; known versions: ${DATASET_VERSIONS.join(', ')}`,
          );
        }

        version = value;
        index = consumed;
        break;
      }

      case '--out': {
        const [value, consumed] = valueOf(flag, inline, index);

        outDirectory = value;
        index = consumed;
        break;
      }

      case '--no-write':
        write = false;
        break;

      case '--help':
      case '-h':
        help = true;
        break;

      default:
        throw new Error(`unknown option '${argument}'\n\n${USAGE}`);
    }
  }

  return version === undefined
    ? { ablation, outDirectory, write, help }
    : { version, ablation, outDirectory, write, help };
};

/* -------------------------------------------------------------------------- */
/* Entry point                                                                */
/* -------------------------------------------------------------------------- */

const main = async (): Promise<void> => {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    console.log(USAGE);
    return;
  }

  // Printed, never recorded: a duration in the artifact would break Req 20.5.
  const startedAt = Date.now();
  const result = await runEvaluation({ version: options.version, ablation: options.ablation });
  const elapsedMs = Date.now() - startedAt;

  console.log(result.markdown);

  const { dataset } = result.artifact;

  if (options.write) {
    const written = writeResults(result, options.outDirectory);

    console.log(`wrote ${written.jsonPath}`);
    console.log(`wrote ${written.markdownPath}`);
  } else {
    console.log(`--no-write: nothing written (would be ${resultsBasename(dataset)}.json/.md)`);
  }

  console.log(
    `replayed ${String(dataset.caseCount)} cases from ${dataset.version} ` +
      `(seed ${String(dataset.seed)}) in ${String(elapsedMs)} ms, ` +
      `${String(result.coverageCalls)} STUB coverage call(s), ` +
      `${String(result.artifact.runs.length)} run(s) and ` +
      `${String(result.artifact.ablation.length)} ablation variant(s)`,
  );
  // Req 20.6, stated in the output so a reader does not have to take it on trust.
  console.log(`forgeModulesLoaded: ${String(loadedForgeModules().length)}`);
};

main().catch((error: unknown) => {
  console.error(
    `intent-drift-guard: evaluation failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
