/**
 * Runs a program that can only reach the folders it's given:
 *
 *   bun landlock.ts <spec as JSON> -- <program> [args…]
 *
 * It locks itself in with Linux's Landlock, then replaces itself with the program, which keeps the lock, as
 * does everything the program starts. sandbox.ts starts one for each tool call of a chat. Without arguments,
 * it checks that Landlock works here and prints its ABI version.
 *
 * Landlock locks in the calling thread only, and Bun has others, so nothing runs here between locking and
 * replacing the process. Once replaced, only the locked thread is left.
 */
import { CString, dlopen, FFIType, ptr, read } from "bun:ffi";
import { statSync } from "node:fs";

export interface LandlockSpec {
  /** Folders the program can do anything in. */
  readWrite: string[];
  /** Folders it can read and run programs from. */
  readOnly: string[];
  /** Folders it can read files from by name, but not list. */
  readFilesOnly: string[];
  /** Folders of devices it can read and write, like /dev/null. */
  devices: string[];
  cwd: string;
  /** The program's whole environment. */
  env: Record<string, string>;
}

// From linux/landlock.h. The syscall numbers are the same on every architecture.
const SYS_CREATE_RULESET = 444;
const SYS_ADD_RULE = 445;
const SYS_RESTRICT_SELF = 446;
const CREATE_RULESET_VERSION = 1;
const RULE_PATH_BENEATH = 1;
const PR_SET_NO_NEW_PRIVS = 38;
const O_PATH = 0o10000000;
const O_CLOEXEC = 0o2000000;

const EXECUTE = 1 << 0;
const WRITE_FILE = 1 << 1;
const READ_FILE = 1 << 2;
const READ_DIR = 1 << 3;
/** Every right of ABI 1, from EXECUTE to MAKE_SYM. */
const ABI_1_RIGHTS = (1 << 13) - 1;
const REFER = 1 << 13;
const TRUNCATE = 1 << 14;
/** The rights that apply to a file. The others are about what's in a folder. */
const FILE_RIGHTS = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE;
const SCOPE_ABSTRACT_UNIX_SOCKET = 1 << 0;
const SCOPE_SIGNAL = 1 << 1;

const LIBC = {
  syscall: {
    args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64],
    returns: FFIType.i64_fast,
  },
  prctl: {
    args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
    returns: FFIType.i32,
  },
  open: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
  chdir: { args: [FFIType.ptr], returns: FFIType.i32 },
  execve: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  __errno_location: { args: [], returns: FFIType.ptr },
  strerror: { args: [FFIType.i32], returns: FFIType.ptr },
} as const;

const libc = openLibc();

function openLibc() {
  try {
    return dlopen("libc.so.6", LIBC).symbols;
  } catch {
    process.stderr.write("clnk sandbox: Landlock needs Linux with glibc\n");
    process.exit(126);
  }
}

/** Exits like a shell does for a program it can't run. */
function fail(what: string): never {
  const errno = read.i32(libc.__errno_location()!, 0);
  const reason = new CString(libc.strerror(errno)).toString();
  process.stderr.write(`clnk sandbox: ${what}: ${reason}\n`);
  process.exit(126);
}

function check(result: number | bigint, what: string): number {
  if (Number(result) < 0) fail(what);
  return Number(result);
}

/** C strings and arrays of them have to outlive the calls that use them. */
const keep: unknown[] = [];

function cString(text: string) {
  const bytes = Buffer.from(`${text}\0`);
  keep.push(bytes);
  return ptr(bytes);
}

function cStrings(texts: string[]) {
  const pointers = new BigUint64Array(texts.length + 1);
  texts.forEach((text, index) => (pointers[index] = BigInt(cString(text))));
  keep.push(pointers);
  return ptr(pointers);
}

function abiVersion(): number {
  return check(
    libc.syscall(SYS_CREATE_RULESET, 0, 0, CREATE_RULESET_VERSION, 0),
    "Landlock is not available",
  );
}

/** Starts a ruleset that denies everything it handles. Rules then allow some of it back. */
function createRuleset(abi: number): { fd: number; handled: number } {
  let handled = ABI_1_RIGHTS;
  if (abi >= 2) handled |= REFER;
  if (abi >= 3) handled |= TRUNCATE;
  // handled_access_fs, handled_access_net, scoped. Kernels before ABI 6 take the first field only.
  const attr = new BigUint64Array([
    BigInt(handled),
    0n,
    BigInt(abi >= 6 ? SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL : 0),
  ]);
  const size = abi >= 6 ? 24 : 8;
  const fd = check(
    libc.syscall(SYS_CREATE_RULESET, ptr(attr), size, 0, 0),
    "creating a Landlock ruleset",
  );
  return { fd, handled };
}

function allow(
  ruleset: { fd: number; handled: number },
  path: string,
  rights: number,
) {
  let isDir: boolean;
  try {
    isDir = statSync(path).isDirectory();
  } catch {
    // Not every system has every folder, e.g. /lib64.
    return;
  }
  const allowed = rights & ruleset.handled & (isDir ? ~0 : FILE_RIGHTS);
  const fd = check(libc.open(cString(path), O_PATH | O_CLOEXEC), path);
  // struct landlock_path_beneath_attr is packed: allowed_access, then parent_fd.
  const attr = Buffer.alloc(12);
  attr.writeBigUInt64LE(BigInt(allowed), 0);
  attr.writeInt32LE(fd, 8);
  check(
    libc.syscall(SYS_ADD_RULE, ruleset.fd, RULE_PATH_BENEATH, ptr(attr), 0),
    `allowing ${path}`,
  );
  libc.close(fd);
}

function lockIn(abi: number, spec?: LandlockSpec) {
  const ruleset = createRuleset(abi);
  if (spec) {
    for (const path of spec.readWrite) allow(ruleset, path, ruleset.handled);
    for (const path of spec.readOnly)
      allow(ruleset, path, EXECUTE | READ_FILE | READ_DIR);
    for (const path of spec.readFilesOnly) allow(ruleset, path, READ_FILE);
    for (const path of spec.devices)
      allow(ruleset, path, READ_FILE | WRITE_FILE);
  }
  check(libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "setting no_new_privs");
  check(
    libc.syscall(SYS_RESTRICT_SELF, ruleset.fd, 0, 0, 0),
    "applying the Landlock ruleset",
  );
  libc.close(ruleset.fd);
}

function main() {
  const args = process.argv.slice(2);
  const abi = abiVersion();
  if (!args.length) {
    // Locking in with no rules at all shows the kernel lets this process do it.
    lockIn(abi);
    process.stdout.write(`${abi}\n`);
    return;
  }

  const separator = args.indexOf("--");
  const spec = JSON.parse(args[0]) as LandlockSpec;
  const argv = args.slice(separator + 1);
  if (separator !== 1 || !argv.length)
    throw new Error("Usage: landlock.ts <spec> -- <program> [args…]");
  const program = Bun.which(argv[0], { PATH: spec.env.PATH ?? "" });
  if (!program) {
    process.stderr.write(`clnk sandbox: ${argv[0]}: command not found\n`);
    process.exit(127);
  }
  const env = Object.entries(spec.env).map(
    ([name, value]) => `${name}=${value}`,
  );
  const path = cString(program);
  const argvPointers = cStrings(argv);
  const envPointers = cStrings(env);
  const cwd = cString(spec.cwd);

  lockIn(abi, spec);
  check(libc.chdir(cwd), `changing to ${spec.cwd}`);
  libc.execve(path, argvPointers, envPointers);
  fail(`running ${program}`);
}

main();
