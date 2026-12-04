/**
 * PLAN_6 A3 — the failure catalog (§14).
 *
 * DATA, NOT CODE. Every entry here is seeded into `app_failure_rules` as a
 * builtin row, so a new cause is a row a workspace can add or override without
 * a deploy. Nothing in this file executes; `explain.ts` matches it and
 * `autofix` is a bounded action the route interprets, never a shell command.
 *
 * Ordering: `priority` decides, highest first. Specific causes (OOM, image
 * pull) must outrank generic ones (build failed) or the generic rule wins the
 * race and the user reads a worse sentence than the platform actually knows.
 */

export type FailurePhase =
  | 'pending'
  | 'queued'
  | 'building'
  | 'testing'
  | 'packaging'
  | 'deploying'
  | 'health_check'
  | 'failed'

export type FailureSource = 'pipeline' | 'deployment' | 'k8s' | 'unknown'

/** The bounded set of things "Fix Automatically" may do. Nothing else is executable. */
export type FixAction =
  | 'add_env_var'
  | 'change_port'
  | 'raise_memory'
  | 'set_registry_credentials'
  | 'retry'

export interface FailureMatcher {
  /** matched against the log tail, the error string and the k8s reason */
  pattern: string
  flags?: string
  /** restrict to these §33 phases; empty = any */
  phases?: FailurePhase[]
  sources?: FailureSource[]
  /** process exit codes that also imply this cause (137 = OOM kill) */
  exitCodes?: number[]
}

export interface FailureCopy {
  /** §14 "What happened" — one sentence, no jargon. `$1`..`$9` = regex captures. */
  what: string
  /** §14 "Why it happened" */
  why: string
  /** §14 "Recommended fix" — always present, even when nothing is automatable */
  fixText: string
  /** §15 simple-mode line for this cause; falls back to `what` */
  simple?: string
}

export interface FailureAutofix {
  action: FixAction
  /** which row the action writes: the app config, the deploy service, the env vars */
  target: 'app' | 'service' | 'env_var' | 'registry' | 'deployment'
  /** static params; `$1` placeholders are filled from the match before storing */
  params?: Record<string, string | number | boolean>
  /** button label — "Add DATABASE_URL", not "Run action" */
  label: string
  /** what the user still has to supply, if anything */
  needs?: ('value' | 'confirmation')[]
}

export interface FailureRuleDef {
  cause: string
  priority: number
  matcher: FailureMatcher
  copy: FailureCopy
  autofix: FailureAutofix | null
  /** 0..100 — how sure this pattern is when it fires */
  confidence: number
}

export const BUILTIN_FAILURE_RULES: FailureRuleDef[] = [
  // ---- runtime configuration --------------------------------------------------------
  {
    cause: 'missing_env_var',
    priority: 100,
    confidence: 90,
    matcher: {
      pattern:
        String.raw`(?:environment variable|env var|config(?:uration)? (?:key|value))\s+["'\`]?([A-Z][A-Z0-9_]{2,})["'\`]?\s+(?:is\s+)?(?:missing|not set|required|undefined)` +
        String.raw`|(?:missing|no)\s+(?:required\s+)?(?:environment variable|env var)\s+["'\`]?([A-Z][A-Z0-9_]{2,})` +
        String.raw`|([A-Z][A-Z0-9_]{2,})\s+(?:is\s+)?(?:not defined|is not set|must be set|is required)` +
        String.raw`|process\.env\.([A-Z][A-Z0-9_]{2,})\s+is\s+(?:not defined|undefined)`,
      flags: 'i',
      sources: ['deployment', 'k8s', 'pipeline'],
    },
    copy: {
      what: '$1 is missing.',
      why: 'The application started but could not read $1, so it stopped before it could serve traffic.',
      fixText: 'Add $1 to this environment’s variables and deploy again.',
      simple: 'The application is missing a required setting: $1.',
    },
    autofix: { action: 'add_env_var', target: 'env_var', label: 'Add $1', needs: ['value'] },
  },
  {
    cause: 'db_connection_refused',
    priority: 95,
    confidence: 85,
    matcher: {
      pattern:
        String.raw`ECONNREFUSED[^\n]*:(?:5432|3306|27017|6379)` +
        String.raw`|PSQLException[^\n]*Connection refused` +
        String.raw`|could not connect to (?:server|database)` +
        String.raw`|connection to server at [^\n]+ failed` +
        String.raw`|MongoNetworkError|SequelizeConnectionRefusedError|Can't connect to MySQL server`,
      flags: 'i',
    },
    copy: {
      what: 'The application could not reach its database.',
      why: 'The database refused the connection — usually a wrong host or port, a database that is not running, or a firewall between the two.',
      fixText:
        'Check the database connection string for this environment, then confirm the database accepts connections from this deployment.',
      simple: 'Database connection failed. The database server rejected the connection.',
    },
    autofix: null,
  },
  {
    cause: 'port_mismatch',
    priority: 92,
    confidence: 80,
    matcher: {
      pattern:
        String.raw`(?:listening|server (?:is )?(?:running|started)|bound)\s+(?:on|at)\s+(?:[^\s]*:)?(\d{2,5})` +
        String.raw`|EADDRINUSE[^\n]*:(\d{2,5})`,
      flags: 'i',
      phases: ['deploying', 'health_check'],
    },
    copy: {
      what: 'The application is listening on port $1, but the platform is checking a different port.',
      why: 'Health checks probe the port configured for this application. When the app binds another port the check never passes, so the deployment is rolled back even though the app is alive.',
      fixText: 'Set the application port to $1, or make the app listen on the configured port.',
      simple: 'The application started on the wrong port, so the health check failed.',
    },
    autofix: { action: 'change_port', target: 'app', label: 'Use port $1', needs: [] },
  },

  // ---- capacity ---------------------------------------------------------------------
  {
    cause: 'oom_killed',
    priority: 90,
    confidence: 95,
    matcher: {
      pattern: String.raw`OOMKilled|out of memory|Killed process|JavaScript heap out of memory|MemoryError`,
      flags: 'i',
      exitCodes: [137],
    },
    copy: {
      what: 'The application ran out of memory and was stopped.',
      why: 'The container asked for more memory than its limit allows, so the system killed it.',
      fixText: 'Raise the memory limit for this application, or reduce what it loads at start-up.',
      simple: 'The application used more memory than it is allowed and was stopped.',
    },
    autofix: { action: 'raise_memory', target: 'service', params: { factor: 2 }, label: 'Double the memory limit', needs: ['confirmation'] },
  },
  {
    cause: 'node_capacity',
    priority: 88,
    confidence: 90,
    matcher: {
      pattern: String.raw`FailedScheduling|Insufficient (?:cpu|memory)|0/\d+ nodes are available`,
      flags: 'i',
      sources: ['deployment', 'k8s'],
    },
    copy: {
      what: 'There is no machine with room to run this application.',
      why: 'Every node in the cluster is already using its CPU or memory, so the scheduler has nowhere to place the new container.',
      fixText: 'Free capacity by scaling something down, add a node, or lower this application’s resource request.',
      simple: 'The cluster has no free capacity to start the application.',
    },
    autofix: null,
  },
  {
    cause: 'disk_full',
    priority: 87,
    confidence: 90,
    matcher: { pattern: String.raw`ENOSPC|no space left on device|disk quota exceeded`, flags: 'i' },
    copy: {
      what: 'The build or the host ran out of disk space.',
      why: 'Writing the workspace, the image layers or the logs needed more space than the machine had left.',
      fixText: 'Free disk space on the build host (old images and build caches are usually the bulk of it), then run the deploy again.',
      simple: 'The machine ran out of disk space.',
    },
    autofix: { action: 'retry', target: 'deployment', label: 'Try again', needs: [] },
  },

  // ---- registry / image -------------------------------------------------------------
  {
    cause: 'registry_auth_failed',
    priority: 86,
    confidence: 92,
    matcher: {
      pattern:
        String.raw`denied: requested access to the resource is denied|unauthorized: authentication required|no basic auth credentials|401 Unauthorized[^\n]*registry|docker login`,
      flags: 'i',
    },
    copy: {
      what: 'The container registry rejected the credentials.',
      why: 'Pushing or pulling the image needs registry credentials, and the ones this workspace uses were refused.',
      fixText: 'Re-apply the registry credentials for this application, or fix them in the platform’s registry settings.',
      simple: 'The container registry rejected the login.',
    },
    autofix: {
      action: 'set_registry_credentials',
      target: 'registry',
      label: 'Re-apply registry credentials',
      needs: [],
    },
  },
  {
    cause: 'image_pull_failed',
    priority: 85,
    confidence: 90,
    matcher: {
      pattern: String.raw`ImagePullBackOff|ErrImagePull|manifest unknown|manifest for [^\s]+ not found|pull access denied`,
      flags: 'i',
    },
    copy: {
      what: 'The cluster could not download the application image.',
      why: 'The image name does not exist in the registry, or the cluster has no credentials to pull it.',
      fixText: 'Confirm the build pushed the image, then check the pull credentials for this environment.',
      simple: 'The image for this application could not be downloaded.',
    },
    autofix: {
      action: 'set_registry_credentials',
      target: 'registry',
      label: 'Re-apply pull credentials',
      needs: [],
    },
  },

  {
    // The classic builder on the containerd image store, restoring a `cachefrom`
    // layer: a `moby-dangling@sha256:…` record exists but names content that is
    // gone or half written. Same base image → same record → every build fails at
    // the same step, whatever the commit. docker-build already rebuilds once
    // without cache when it sees this, so reaching here means the host needs hands.
    cause: 'docker_layer_cache_corrupt',
    priority: 88,
    confidence: 90,
    matcher: {
      pattern: String.raw`failed to restore cached image|failed to create(?:d)? cache(?:d)? image|already exists, but failed to resolve`,
      flags: 'i',
      phases: ['building'],
    },
    copy: {
      what: 'The build server’s Docker image cache is corrupted.',
      why: 'Docker on the build host holds a cached image record whose data is missing, so every build that reaches that layer fails the same way — the code is not the cause, and retrying will not help.',
      fixText:
        'On the Docker build host run `docker image prune -f` and `docker builder prune -f` (restart the Docker daemon if it persists), then run the build again.',
      simple: 'The build server’s image cache is broken — it needs cleaning on the host.',
    },
    autofix: null,
  },

  // ---- build ------------------------------------------------------------------------
  {
    cause: 'build_script_missing',
    priority: 80,
    confidence: 90,
    matcher: {
      pattern: String.raw`(?:npm ERR!\s*)?[Mm]issing script:\s*["']?([\w:-]+)|Unknown command "?([\w:-]+)"?|command not found: ([\w:-]+)`,
      flags: '',
      phases: ['building', 'packaging'],
    },
    copy: {
      what: 'The build command "$1" does not exist in this repository.',
      why: 'The configured build step runs "$1", but the project defines no such script, so the build stopped immediately.',
      fixText: 'Change the build command for this application, or add the script to the repository.',
      simple: 'The build stopped: the configured build command does not exist.',
    },
    autofix: null,
  },
  // Above `dependency_install_failed`: a frozen install that refuses a stale
  // lockfile is not a package that could not be found, and "check the version"
  // sends the reader to the wrong file.
  {
    cause: 'lockfile_out_of_sync',
    priority: 79,
    confidence: 95,
    matcher: {
      pattern:
        String.raw`can only install packages when your package\.json and package-lock\.json` +
        String.raw`|can only install with an existing package-lock\.json` +
        String.raw`|ERR_PNPM_OUTDATED_LOCKFILE|because pnpm-lock\.yaml is not up to date` +
        String.raw`|Your lockfile needs to be updated, but yarn was run with` +
        String.raw`|The lockfile would have been modified by this install, which is explicitly forbidden` +
        String.raw`|lockfile had changes, but lockfile is frozen`,
      flags: '',
      phases: ['building', 'packaging'],
    },
    copy: {
      what: 'The lockfile does not match package.json, so dependencies were not installed.',
      why: 'The build installs exactly what the committed lockfile lists. package.json names a dependency or version the lockfile does not, usually because the lockfile was not committed after a change.',
      fixText:
        'Run the install locally (npm install, pnpm install, yarn or bun install), commit the updated lockfile and push again. To install without the lockfile instead, change the install command for this application.',
      simple: 'The lockfile is out of date with package.json.',
    },
    autofix: null,
  },
  {
    cause: 'dependency_install_failed',
    priority: 78,
    confidence: 85,
    matcher: {
      pattern:
        String.raw`npm ERR!\s*code\s*(?:E404|ERESOLVE|ENOTFOUND)` +
        String.raw`|ERROR: No matching distribution found` +
        String.raw`|Could not find a version that satisfies` +
        String.raw`|go: [^\n]*: module [^\n]* not found` +
        String.raw`|error: failed to (?:select a version|download)` +
        String.raw`|Could not resolve dependencies`,
      flags: 'i',
      phases: ['building'],
    },
    copy: {
      what: 'Installing the project dependencies failed.',
      why: 'A package could not be downloaded or resolved — a wrong version, a private package with no credentials, or a registry that was unreachable.',
      fixText: 'Check the failing package in the log below, then fix the version or the access it needs.',
      simple: 'The application’s dependencies could not be installed.',
    },
    autofix: { action: 'retry', target: 'deployment', label: 'Try again', needs: [] },
  },
  {
    cause: 'test_failed',
    priority: 76,
    confidence: 85,
    matcher: {
      pattern:
        String.raw`Tests?:\s+\d+ failed|\d+ (?:test|spec)s? failed|FAIL\s+[^\s]+|AssertionError|FAILED \(failures=\d+\)|--- FAIL:`,
      flags: '',
      phases: ['testing', 'building'],
    },
    copy: {
      what: 'The tests failed, so nothing was deployed.',
      why: 'The pipeline runs the project’s tests before building an image. A failing test stops the deploy on purpose — the running version is untouched.',
      fixText: 'Fix the failing test in the repository and push again.',
      simple: 'The tests failed, so this version was not deployed.',
    },
    autofix: null,
  },

  // ---- jvm ---------------------------------------------------------------------------
  // New causes rather than wider patterns on the rules above: those are seeded
  // into `app_failure_rules`, and a seeded row outlives an edit to this file.
  {
    cause: 'java_heap_exhausted',
    // above `oom_killed`, whose `MemoryError` also matches this line: the fix is
    // the same, but nothing killed the container — the JVM ran out inside it
    priority: 91,
    confidence: 90,
    matcher: {
      pattern: String.raw`java\.lang\.OutOfMemoryError(?::\s*([^\n]+))?|GC overhead limit exceeded`,
      flags: '',
      // a build that runs out of heap is the job's limit, which this fix does not touch
      sources: ['deployment', 'k8s'],
    },
    copy: {
      what: 'The application ran out of Java heap memory.',
      why: 'The JVM sizes its heap from the memory the container is allowed. The application needed more than that share, so it failed with an OutOfMemoryError.',
      fixText: 'Raise the memory limit for this application — the heap grows with it — or reduce what it holds in memory.',
      simple: 'The application ran out of memory.',
    },
    autofix: { action: 'raise_memory', target: 'service', params: { factor: 2 }, label: 'Double the memory limit', needs: ['confirmation'] },
  },
  {
    cause: 'java_version_mismatch',
    priority: 82,
    confidence: 90,
    matcher: {
      pattern:
        String.raw`Unsupported class file major version (\d+)` +
        String.raw`|invalid (?:source|target) release:?\s*([\d.]+)` +
        String.raw`|release version ([\d.]+) not supported` +
        String.raw`|UnsupportedClassVersionError` +
        String.raw`|compiled by a more recent version of the Java Runtime`,
      flags: '',
    },
    copy: {
      what: 'The code and the Java version it was built or run with do not match.',
      why: 'The project targets one Java release and the build or runtime image carries another, so the compiler or the JVM refused it.',
      fixText: 'Set the Java version for this application to the one the project declares, then run the pipeline again.',
      simple: 'The application needs a different Java version than the one it was given.',
    },
    autofix: null,
  },
  {
    cause: 'build_tool_missing',
    priority: 81,
    confidence: 90,
    matcher: {
      pattern: String.raw`(?:^|[\s:])((?:\./)?(?:mvnw?|gradlew?)): (?:command )?not found|(?:\./)?(mvnw|gradlew): (?:No such file or directory|Permission denied)`,
      flags: 'm',
      phases: ['building', 'testing', 'packaging'],
    },
    copy: {
      what: 'The build command "$1" could not be run.',
      why: 'The build image has a JDK but no "$1", or the repository’s wrapper script is missing or not executable.',
      fixText: 'Commit the Maven or Gradle wrapper and call it as "sh ./mvnw" or "sh ./gradlew", or run the job on a maven or gradle image.',
      simple: 'The build stopped: the build tool is not available.',
    },
    autofix: null,
  },
  {
    cause: 'java_compile_failed',
    priority: 79,
    confidence: 90,
    matcher: {
      pattern:
        String.raw`COMPILATION ERROR|Compilation failed; see the compiler error output|error: cannot find symbol` +
        String.raw`|Execution failed for task ':(?:[\w-]+:)*compile\w*'`,
      flags: '',
      phases: ['building', 'testing', 'packaging'],
    },
    copy: {
      what: 'The code did not compile.',
      why: 'The Java compiler rejected the source, so the build stopped before anything was packaged.',
      fixText: 'Read the first compiler error in the log below, fix it in the repository and push again.',
      simple: 'The build stopped: the code does not compile.',
    },
    autofix: null,
  },
  {
    cause: 'java_dependency_resolve_failed',
    priority: 78,
    confidence: 85,
    matcher: {
      pattern:
        String.raw`Could not resolve all (?:files|dependencies|artifacts)|Could not transfer artifact ([^\s]+)` +
        String.raw`|Non-resolvable parent POM|Could not find artifact ([^\s]+)`,
      flags: '',
      phases: ['building', 'testing'],
    },
    copy: {
      what: 'A dependency of the project could not be downloaded.',
      why: 'Maven or Gradle could not find or reach an artifact — a wrong version, a private repository with no credentials, or a module of this repository that was not built first.',
      fixText: 'Check the artifact named in the log below. For a private repository, add its credentials as pipeline secrets.',
      simple: 'The application’s dependencies could not be downloaded.',
    },
    autofix: { action: 'retry', target: 'deployment', label: 'Try again', needs: [] },
  },
  {
    cause: 'java_test_failed',
    priority: 77,
    confidence: 85,
    matcher: {
      pattern:
        String.raw`There are test failures|Tests run: \d+, Failures: [1-9]|Tests run: \d+, Failures: \d+, Errors: [1-9]` +
        String.raw`|\d+ tests? completed, \d+ failed|Execution failed for task ':(?:[\w-]+:)*test'`,
      flags: '',
      phases: ['testing', 'building'],
    },
    copy: {
      what: 'The tests failed, so nothing was deployed.',
      why: 'The pipeline runs the project’s tests before building an image. A failing test stops the deploy on purpose — the running version is untouched.',
      fixText: 'Fix the failing test in the repository and push again.',
      simple: 'The tests failed, so this version was not deployed.',
    },
    autofix: null,
  },
  {
    cause: 'java_jar_not_runnable',
    priority: 75,
    confidence: 90,
    matcher: {
      pattern: String.raw`no main manifest attribute|Unable to access jarfile ([^\n]+)|Could not find or load main class ([^\s]+)`,
      flags: '',
    },
    copy: {
      what: 'The start command points at a jar that cannot be run.',
      why: 'The jar is missing, or it is a plain library jar with no entry point — the build did not produce the runnable one the start command names.',
      fixText: 'Check the start command against what the build writes: Spring Boot leaves one jar in target/ or build/libs/, Quarkus runs target/quarkus-app/quarkus-run.jar.',
      simple: 'The application could not start: its jar file is missing or not runnable.',
    },
    autofix: null,
  },

  // ---- python ------------------------------------------------------------------------
  // Above `dependency_install_failed` and `crash_on_boot`, which match the same
  // lines with a sentence that does not say what to change.
  {
    cause: 'python_version_mismatch',
    priority: 83,
    confidence: 90,
    matcher: {
      pattern:
        String.raw`requires a different Python: ([\d.]+) not in ['"]?([^'"\n]+)` +
        String.raw`|versions that require a different python version` +
        String.raw`|Python version \(?([\d.]+)\)? is not (?:supported|allowed) by the project` +
        String.raw`|No interpreter found for Python ([^\n]+)`,
      flags: 'i',
    },
    copy: {
      what: 'The project needs a different Python version than the one it was built with.',
      why: 'The project or one of its packages declares the Python versions it supports, and the build image carries one outside that range, so the installer refused.',
      fixText: 'Set the Python version for this application to one the project supports, then run the pipeline again.',
      simple: 'The application needs a different Python version than the one it was given.',
    },
    autofix: null,
  },
  {
    cause: 'python_install_misconfigured',
    priority: 82,
    confidence: 90,
    matcher: {
      pattern:
        String.raw`Could not open requirements file: [^\n]*['"]([^'"\n]+)['"]` +
        String.raw`|does not appear to be a Python project` +
        String.raw`|Poetry could not find a pyproject\.toml` +
        String.raw`|Pipfile\.lock[^\n]*out of date` +
        String.raw`|No file/folder found for package ([^\s]+)`,
      flags: 'i',
      phases: ['building', 'testing', 'packaging', 'deploying'],
    },
    copy: {
      what: 'The install command does not match how this project declares its dependencies.',
      why: 'The command asked the installer for a file or a layout this repository does not have — a requirements file that is not there, a lock that is out of date, or a project that is not an installable package.',
      fixText: 'Change the install command to the one this project uses (pip with a requirements file, Poetry, uv or Pipenv), or detect the repository again so it is read from the files.',
      simple: 'The dependencies could not be installed: the install command does not fit this project.',
    },
    autofix: null,
  },
  {
    cause: 'python_host_pip_refused',
    priority: 82,
    confidence: 95,
    matcher: {
      pattern: String.raw`externally-managed-environment`,
      flags: '',
    },
    copy: {
      what: 'The host refused to install Python packages into its own Python.',
      why: 'Current Debian and Ubuntu protect the system Python: pip may only install into a virtual environment, and this deploy tried to install outside one.',
      fixText: 'Change how the process is supervised to "Python venv", which installs into an environment of the application’s own.',
      simple: 'The server would not install the application’s Python packages.',
    },
    autofix: null,
  },
  {
    cause: 'python_server_missing',
    priority: 80,
    confidence: 90,
    matcher: {
      pattern:
        String.raw`(?:^|[\s:])(uvicorn|gunicorn|hypercorn|daphne|celery|streamlit|flask|python3?): (?:command )?not found` +
        String.raw`|No module named ['"]?(uvicorn|gunicorn|hypercorn|daphne)\b`,
      flags: 'm',
    },
    copy: {
      what: 'The start command runs "$1", which is not installed.',
      why: 'The start command names a program the image or the host does not have. A server such as uvicorn or gunicorn is a dependency like any other and has to be in the project’s own list.',
      fixText: 'Add "$1" to the project’s dependencies, or change the start command to a program the project installs.',
      simple: 'The application could not start: "$1" is not installed.',
    },
    autofix: null,
  },
  {
    cause: 'python_app_not_found',
    priority: 79,
    confidence: 90,
    matcher: {
      pattern:
        String.raw`Error loading ASGI app\. (?:Could not import module "([^"\n]+)"|Attribute "[^"\n]+" not found in module "([^"\n]+)")` +
        String.raw`|Failed to find attribute '[^'\n]+' in '([^'\n]+)'` +
        String.raw`|Failed to find application object[^\n]*`,
      flags: '',
    },
    copy: {
      what: 'The start command points at "$1", which does not hold the application.',
      why: 'The server was told to load the application from a module or a variable name that this project does not have, so it stopped before serving anything.',
      fixText: 'Change the start command to name the file and variable that create the application — for "app = FastAPI()" in main.py that is "main:app".',
      simple: 'The application could not start: the start command names the wrong file.',
    },
    autofix: null,
  },
  {
    cause: 'python_module_missing',
    priority: 76,
    confidence: 85,
    matcher: {
      pattern: String.raw`ModuleNotFoundError: No module named ['"]?([^'"\n]+)|ImportError: No module named ['"]?([^'"\n]+)`,
      flags: '',
    },
    copy: {
      what: 'The Python module "$1" could not be imported.',
      why: 'Either a package the code imports is not in the project’s dependency list, so it was never installed, or the start command names a module that is not in this project.',
      fixText: 'Add the missing package to the project’s dependencies, or correct the module name in the start command.',
      simple: 'The application could not start: a Python module it needs is missing.',
    },
    autofix: null,
  },

  // ---- runtime ----------------------------------------------------------------------
  {
    cause: 'crash_on_boot',
    priority: 74,
    confidence: 80,
    matcher: {
      pattern:
        String.raw`CrashLoopBackOff|Error: Cannot find module ['"]?([^'"\n]+)|ModuleNotFoundError: No module named ['"]?([^'"\n]+)|Back-off restarting failed container`,
      flags: '',
    },
    copy: {
      what: 'The application crashed as soon as it started.',
      why: 'The container starts, throws, and exits, so the platform keeps restarting it. This is almost always a missing file, a missing dependency or a bad start command.',
      fixText: 'Read the first error in the technical log below — it is the real cause — then fix the start command or the missing dependency.',
      simple: 'The application crashed immediately after starting.',
    },
    autofix: null,
  },
  {
    cause: 'health_check_timeout',
    priority: 70,
    confidence: 80,
    matcher: {
      pattern:
        String.raw`rollout of [^\n]* timed out|health check[^\n]*(?:failed|timed out)|readiness probe failed|liveness probe failed|progress deadline exceeded`,
      flags: 'i',
    },
    copy: {
      what: 'The new version never became healthy.',
      why: 'The application was started but never answered its health check in time, so the deployment was stopped and the previous version kept serving traffic.',
      fixText: 'Check that the app listens on the configured port and finishes starting within the health-check window.',
      simple: 'The new version never passed its health check, so the previous version is still running.',
    },
    autofix: null,
  },
  // ---- docs/APP_STORAGE.md S3 — persistent disks ------------------------------------
  // The kubernetes driver writes `storage <name>: <sentence>` into the deploy log
  // when a deploy with disks fails (volumes.ts → problemLogLines), and refuses a
  // claim it did not create in words of its own. These rules give those lines the
  // full what / why / fix. They outrank `health_check_timeout`: the rollout timed
  // out BECAUSE of the disk, and that is the sentence worth reading.
  {
    cause: 'storage_no_class',
    priority: 98,
    confidence: 95,
    matcher: {
      pattern: String.raw`storage ([a-z][a-z0-9-]*): \1 cannot be created: (?:the cluster has no default storage class|its storage class[^\n]* does not exist)`,
      flags: 'i',
      sources: ['deployment', 'k8s'],
    },
    copy: {
      what: 'The disk $1 could not be created.',
      why: 'The cluster has no storage class that can create it — either there is no default class, or the one this disk names does not exist.',
      fixText: 'Mark a storage class as the cluster default, or detach the disk and add it again with a class the cluster has (Scaling & storage).',
      simple: 'The disk $1 could not be created on the cluster.',
    },
    autofix: null,
  },
  {
    cause: 'storage_provisioning_failed',
    priority: 97,
    confidence: 85,
    matcher: {
      pattern: String.raw`storage ([a-z][a-z0-9-]*): (?:The storage provider refused to create|\1 cannot be created: the namespace's storage quota)`,
      flags: 'i',
      sources: ['deployment', 'k8s'],
    },
    copy: {
      what: 'The storage provider did not create the disk $1.',
      why: 'The cluster asked its storage provider for the disk and was refused — usually a quota, a permission, or a size or zone the provider does not offer.',
      fixText: 'Read the provider’s message in the deploy log, fix that on the cluster or the cloud account, and deploy again.',
      simple: 'The disk $1 was refused by the storage provider.',
    },
    autofix: null,
  },
  {
    cause: 'storage_multi_attach',
    priority: 98,
    confidence: 90,
    matcher: {
      pattern: String.raw`storage ([a-z][a-z0-9-]*): \1 is still attached to another copy|Multi-Attach error for volume`,
      flags: 'i',
      sources: ['deployment', 'k8s'],
    },
    copy: {
      what: 'The new copy of the app could not attach its disk.',
      why: 'A single-node disk can be attached to one copy at a time, and another copy still held it — the old one had not stopped, or more than one instance was running.',
      fixText: 'Make sure this environment runs one instance and deploys stop the old copy first (Ibrahim sets this for single-node disks), then deploy again. To run several copies, use a shared disk.',
      simple: 'The disk was still in use by another copy of the app.',
    },
    autofix: { action: 'retry', target: 'deployment', label: 'Deploy again' },
  },
  {
    cause: 'storage_mount_failed',
    priority: 96,
    confidence: 80,
    matcher: {
      pattern: String.raw`storage ([a-z][a-z0-9-]*): (?:\1 could not be mounted into the app|The storage behind \1 is gone)`,
      flags: 'i',
      sources: ['deployment', 'k8s'],
    },
    copy: {
      what: 'The disk $1 could not be mounted into the app.',
      why: 'The disk exists, but the node the app was scheduled on could not attach or mount it — or the storage behind it was deleted outside Ibrahim.',
      fixText: 'Read the cluster’s message in the deploy log. If the storage is gone, detach the disk and add a new one.',
      simple: 'The disk $1 could not be mounted.',
    },
    autofix: null,
  },
  {
    cause: 'storage_foreign_claim',
    priority: 99,
    confidence: 95,
    matcher: {
      pattern: String.raw`PersistentVolumeClaim (\S+) (?:already exists and was not created by Ibrahim|belongs to another application|belongs to the \S+ environment)`,
      flags: 'i',
      sources: ['deployment', 'k8s'],
    },
    copy: {
      what: 'A disk with the same name already exists and is not this environment’s.',
      why: 'The claim $1 was made by someone else, another application or another environment. Ibrahim never mounts a disk it did not create for this environment, so another app’s data cannot end up in this one.',
      fixText: 'Detach the disk and add it again under another name, or remove the other claim if nobody needs it.',
      simple: 'A disk with this name already belongs to something else.',
    },
    autofix: null,
  },
]

/** Every cause the catalog can produce, plus the honest fallback. */
export const UNKNOWN_CAUSE = 'unknown'

/**
 * The patterns above are alternations, so the capture that fired is whichever
 * group is defined — group 1 for the first branch, group 3 for the third. Copy
 * templates say `$1` and mean "the thing this rule captured".
 */
export function firstCapture(match: RegExpMatchArray | null | undefined): string | null {
  if (!match) return null
  for (let i = 1; i < match.length; i++) {
    const value = match[i]
    if (value !== undefined && value !== '') return value
  }
  return null
}

/** Fill `$1`..`$9` in a copy template from a match; missing captures degrade to plain wording. */
export function fillCopy(template: string, match: RegExpMatchArray | null | undefined): string {
  const fallback = firstCapture(match)
  return template.replace(/\$(\d)/g, (_, digit: string) => {
    const exact = match?.[Number(digit)]
    return (exact && exact !== '' ? exact : fallback) ?? 'the value'
  })
}
