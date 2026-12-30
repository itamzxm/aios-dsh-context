import { lstat, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Only fixed launcher text and plugin-owned paths enter the shell. Load the
// program separately so fd 0 remains real stdin, including for child programs.
// Remove the private inputs before user code can enumerate the working tree.
const python = [
  'import sys',
  // Keep standard modules ahead of local names such as inspect.py, without
  // losing imports of workspace code such as solution.py.
  "sys.path[:]=[p for p in sys.path if p]",
  "sys.path.append('')",
  'import json,os,types',
  'program=sys.argv[1]',
  "with open(program,encoding='utf-8') as f: spec=json.load(f)",
  'folder=os.path.dirname(program)',
  'os.unlink(program)',
  "os.unlink(os.path.join(folder,'stdin'))",
  'os.rmdir(folder)',
  "sys.argv=['<fastsh_script>',*spec['args']]",
  "main=sys.modules['__main__']=types.ModuleType('__main__')",
  'main.__file__=sys.argv[0]',
  "exec(compile(spec['code'],main.__file__,'exec'),vars(main))",
].join('\n')

const node = [
  "const fs=require('node:fs'),path=require('node:path')",
  'const program=process.argv[1],folder=path.dirname(program)',
  "const spec=JSON.parse(fs.readFileSync(program,'utf8'))",
  'fs.unlinkSync(program)',
  "fs.unlinkSync(path.join(folder,'stdin'))",
  'fs.rmdirSync(folder)',
  "const vm=require('node:vm')",
  "const {registerHooks}=require('node:module')",
  "let name=path.resolve('<fastsh_script>.cjs'),run",
  // Probe syntax only. Never retry a running script, even on SyntaxError.
  "try { run=vm.compileFunction(spec.code,['exports','require','module','__filename','__dirname'],{filename:name,importModuleDynamically:vm.constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER}) }",
  "catch(e) { if (!(e instanceof SyntaxError) || !registerHooks) throw e; name=path.resolve('<fastsh_script>.mjs') }",
  'process.argv=[process.execPath,name,...spec.args]',
  'module.filename=name',
  'require.main=module',
  'if (run) { run.call(exports,exports,require,module,name,process.cwd()) } else {',
  // A one-shot virtual entry keeps native relative imports without placing
  // source in a command, data URL, or file next to the user's modules.
  "const url=require('node:url').pathToFileURL(name).href",
  "const hooks=registerHooks({resolve(id,c,next){return id===url?{url,shortCircuit:true}:next(id,c)},load(id,c,next){if(id!==url)return next(id,c);hooks.deregister();return {format:'module',source:spec.code,shortCircuit:true}}})",
  'import(url)',
  '}',
].join('\n')

function quote(path) {
  return "'" + path.replaceAll('\\', '/').replaceAll("'", "'\"'\"'") + "'"
}

function missing(error) {
  if (error.code !== 'ENOENT') throw error
}

export async function runScript({ language, code, stdin = '', args = [], cwd, timeout_ms, max_output_bytes }, root, run) {
  if (language !== 'python' && language !== 'node') throw new TypeError('Expected python or node')
  if (typeof code !== 'string' || typeof stdin !== 'string' ||
    !Array.isArray(args) || !args.every(arg => typeof arg === 'string')) {
    throw new TypeError('Expected script text, optional stdin text and string arguments')
  }
  const launcher = language === 'python' ? 'python -B -X utf8 -c "' + python + '"' : 'node -e "' + node + '"'
  // A configured fastsh root also confines input redirection. Never use an
  // unverified model-supplied cwd for host-side writes.
  const dir = await mkdtemp(join(resolve(root || tmpdir()), '.fastsh-script-'))
  const owner = await lstat(dir, { bigint: true })
  const program = join(dir, 'program.json')
  const input = join(dir, 'stdin')
  try {
    await writeFile(program, JSON.stringify({ code, args }), { flag: 'wx', mode: 0o600 })
    await writeFile(input, stdin, { flag: 'wx', mode: 0o600 })
    const cmd = launcher + ' ' + quote(program) + ' < ' + quote(input)
    const command = { cmd }
    if (cwd !== undefined) command.cwd = cwd
    if (timeout_ms !== undefined) command.timeout_ms = timeout_ms
    if (max_output_bytes !== undefined) command.max_output_bytes = max_output_bytes
    return await run(command)
  } finally {
    // Only a failed startup needs cleanup. User code runs after rmdir, so
    // a new directory (or link) with the same name must be left alone.
    const current = await lstat(dir, { bigint: true }).catch(missing)
    if (current?.dev === owner.dev && current.ino === owner.ino && current.birthtimeNs === owner.birthtimeNs) {
      await unlink(program).catch(missing)
      await unlink(input).catch(missing)
      await rmdir(dir).catch(missing)
    }
  }
}
