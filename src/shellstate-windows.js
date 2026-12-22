// The state of a session in PowerShell and in cmd. See shellstate.js.
//
// Both get their commands as a script. PowerShell can say what is in a variable,
// so that lists and tables survive as well; of an object it is a copy without
// its methods. In cmd there is nothing but the environment and the folder.

const psQuote = (text) => `'${String(text).replaceAll("'", "''")}'`;

/** The pipe that PowerShell writes to, on systems that have one. */
export const psPipe =
  '((New-Object System.IO.FileStream((New-Object Microsoft.Win32.SafeHandles.SafeFileHandle([IntPtr]3, $true)), [System.IO.FileAccess]::Write)), (New-Object System.Text.UTF8Encoding $false))';
/** And the file, elsewhere. */
export const psFile = (path) => `(${psQuote(path)}, $false, (New-Object System.Text.UTF8Encoding $false))`;

export const power = {
  before: (state, command) => JSON.stringify({ state: state?.script ?? null, command }),

  /** The script around it. `out` says where to write what has become of the state. */
  wrap: (chunks, out) => `
$ErrorActionPreference = 'Continue'
$__tmcp = (${chunks.map((c) => `$env:${c}`).join(' + ')}) | ConvertFrom-Json
Remove-Item ${chunks.map((c) => `Env:${c}`).join(', ')} -ErrorAction SilentlyContinue
$__tmcp_known = @{}; Get-Variable -Scope 0 | ForEach-Object { $__tmcp_known[$_.Name] = $true }; $__tmcp_known.Remove('ErrorActionPreference')
$__tmcp_functions = @{}; Get-ChildItem Function: | ForEach-Object { $__tmcp_functions[$_.Name] = "$($_.Definition)" }
$__tmcp_aliases = @{}; Get-Alias | ForEach-Object { $__tmcp_aliases[$_.Name] = $_.Definition }
if ($__tmcp.state) {
  $__tmcp_s = [System.Management.Automation.PSSerializer]::Deserialize($__tmcp.state)
  foreach ($__tmcp_k in @($__tmcp_s.variables.Keys)) { Set-Variable -Name $__tmcp_k -Value $__tmcp_s.variables[$__tmcp_k] -ErrorAction SilentlyContinue }
  foreach ($__tmcp_k in @($__tmcp_s.functions.Keys)) { Set-Item -LiteralPath "Function:script:$__tmcp_k" -Value ([scriptblock]::Create($__tmcp_s.functions[$__tmcp_k])) }
  foreach ($__tmcp_k in @($__tmcp_s.aliases.Keys)) { Set-Alias -Name $__tmcp_k -Value $__tmcp_s.aliases[$__tmcp_k] -Scope Script -Force -ErrorAction SilentlyContinue }
  Remove-Variable __tmcp_s, __tmcp_k -ErrorAction SilentlyContinue
}
$global:LASTEXITCODE = $null
$__tmcp_code = $null
try { $__tmcp_run = [scriptblock]::Create($__tmcp.command) } catch {
  [Console]::Error.WriteLine($(if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }))
  $__tmcp_run = {}; $__tmcp_code = 1
}
try { . $__tmcp_run } finally {
  if ($null -eq $__tmcp_code) { $__tmcp_code = $global:LASTEXITCODE }
  $__tmcp_v = @{}; $__tmcp_shown = @{}
  foreach ($__tmcp_x in Get-Variable -Scope 0) {
    if ($__tmcp_known[$__tmcp_x.Name] -or $__tmcp_x.Options -match 'ReadOnly|Constant') { continue }
    if ($__tmcp_x.Name -match '^(__tmcp.*|args|input|this|_|PSItem|Matches|foreach|switch|MyInvocation|PSBoundParameters|PSCommandPath|PSScriptRoot|LASTEXITCODE|StackTrace)$') { continue }
    $__tmcp_v[$__tmcp_x.Name] = $__tmcp_x.Value
    if ($__tmcp_x.Value -is [string] -or $__tmcp_x.Value -is [ValueType]) { $__tmcp_shown[$__tmcp_x.Name] = "$($__tmcp_x.Value)" }
  }
  $__tmcp_f = @{}; Get-ChildItem Function: | Where-Object { $__tmcp_functions[$_.Name] -ne "$($_.Definition)" } | ForEach-Object { $__tmcp_f[$_.Name] = "$($_.Definition)" }
  $__tmcp_a = @{}; Get-Alias | Where-Object { $__tmcp_aliases[$_.Name] -ne $_.Definition } | ForEach-Object { $__tmcp_a[$_.Name] = $_.Definition }
  $__tmcp_e = @{}; Get-ChildItem Env: | ForEach-Object { $__tmcp_e[$_.Name] = $_.Value }
  $__tmcp_out = @{
    cwd = (Get-Location -PSProvider FileSystem).ProviderPath; variables = $__tmcp_shown; functions = $__tmcp_f; aliases = $__tmcp_a; env = $__tmcp_e
    script = [System.Management.Automation.PSSerializer]::Serialize(@{ variables = $__tmcp_v; functions = $__tmcp_f; aliases = $__tmcp_a }, 3)
  } | ConvertTo-Json -Depth 4 -Compress
  $__tmcp_w = New-Object System.IO.StreamWriter ${out}
  $__tmcp_w.Write($__tmcp_out); $__tmcp_w.Write([char]0); $__tmcp_w.Write('end'); $__tmcp_w.Write([char]0); $__tmcp_w.Dispose()
}
if ($null -eq $__tmcp_code) { exit 0 } else { exit $__tmcp_code }
`,

  read([text]) {
    const data = JSON.parse(text);
    return {
      kind: 'powershell',
      cwd: data.cwd,
      env: data.env ?? {},
      variables: { ...data.env, ...data.variables },
      functions: data.functions ?? {},
      aliases: Object.fromEntries(Object.entries(data.aliases ?? {})),
      script: data.script,
    };
  },
};

export const cmd = {
  /** `script` is the command as a file, `out` where the environment and the folder go. */
  wrap: (script, out) => [
    '@echo off',
    `call "${script}"`,
    'set "__tmcp_r=%ERRORLEVEL%"',
    // /u: whatever is in there, in a form that does not depend on the code page.
    `>"${out}.env" cmd /u /d /c set`,
    `>"${out}.cwd" cmd /u /d /c cd`,
    'exit /b %__tmcp_r%',
    '',
  ].join('\r\n'),

  read(env, cwd) {
    const pairs = env.split(/\r?\n/).filter((l) => /^[^=]+=/.test(l) && !/^__tmcp/i.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]);
    const map = Object.fromEntries(pairs);
    return { kind: 'cmd', cwd: cwd.trim(), env: map, variables: map, functions: {}, aliases: {} };
  },
};
