/** Types for scripts/warm-jdks.mjs, which tests import. */

/** The JDK folder a java executable is in. */
export declare function homeOf(java: string): string;
/** The java executables in WIRESCRY_JAVA_TARGETS. */
export declare function targetsFrom(env: Record<string, string | undefined>): string[];
/** Reads every regular file under `home` to its end, counting those that can't be read. */
export declare function readAll(home: string): Promise<{ files: number; bytes: number; unreadable: number }>;
/** Reads each java's JDK in turn, logging one line for each. Never throws. */
export declare function warm(
  javas: string[],
  log?: (line: string) => void,
  now?: () => number,
): Promise<void>;
