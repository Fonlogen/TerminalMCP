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
  /** `env` has the variables that are too large to be handed over as such. */
  before: (state, command, env = {}) => JSON.stringify({ state: state?.script ?? null, command, env }),

  /** The script around it. `out` says where to write what has become of the state. */
  wrap: (chunks, out) => `
$ErrorActionPreference = 'Continue'
$__tmcp = (${chunks.map((c) => `$env:${c}`).join(' + ')}) | ConvertFrom-Json
Remove-Item ${chunks.map((c) => `Env:${c}`).join(', ')} -ErrorAction SilentlyContinue
$__tmcp_start = $null
if (-not $__tmcp.state) { $__tmcp_start = @{}; Get-ChildItem Env: | ForEach-Object { $__tmcp_start[$_.Name] = $_.Value } }
$__tmcp_known = @{}; Get-Variable -Scope 0 | ForEach-Object { $__tmcp_known[$_.Name] = $(if ($_.Value -is [string] -or $_.Value -is [ValueType]) { "=$($_.Value)" } else { $true }) }; $__tmcp_known.Remove('ErrorActionPreference')
$__tmcp_lost = @()
foreach ($__tmcp_k in $__tmcp.env.PSObject.Properties) { Set-Item -LiteralPath "Env:$($__tmcp_k.Name)" -Value $__tmcp_k.Value }
$__tmcp_functions = @{}; Get-ChildItem Function: | ForEach-Object { $__tmcp_functions[$_.Name] = "$($_.Definition)" }
$__tmcp_aliases = @{}; Get-Alias | ForEach-Object { $__tmcp_aliases[$_.Name] = $_.Definition }
if ($__tmcp.state) {
  $__tmcp_s = [System.Management.Automation.PSSerializer]::Deserialize($__tmcp.state)
  foreach ($__tmcp_k in @($__tmcp_s.variables.Keys)) { Set-Variable -Name $__tmcp_k -Value $__tmcp_s.variables[$__tmcp_k] -ErrorAction SilentlyContinue }
  foreach ($__tmcp_k in @($__tmcp_s.functions.Keys)) { try { Set-Item -LiteralPath "Function:script:$__tmcp_k" -Value ([scriptblock]::Create($__tmcp_s.functions[$__tmcp_k])) -ErrorAction Stop } catch { $__tmcp_lost += $__tmcp_k } }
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
  $__tmcp_v = @{}; $__tmcp_shown = @{}; $__tmcp_l = @{}
  foreach ($__tmcp_x in Get-Variable -Scope 0) {
    $__tmcp_k = $__tmcp_known[$__tmcp_x.Name]
    # What was there at the start is the shell's, unless it is another now.
    if ($__tmcp_x.Options -match 'ReadOnly|Constant' -or ($null -ne $__tmcp_k -and ($__tmcp_k -is [bool] -or $__tmcp_k -ceq "=$($__tmcp_x.Value)"))) { continue }
    if ($__tmcp_x.Name -match '^(__tmcp.*|args|input|this|_|PSItem|Matches|foreach|switch|MyInvocation|PSBoundParameters|PSCommandPath|PSScriptRoot|LASTEXITCODE|StackTrace|\\?|\\^|\\$)$') { continue }
    $__tmcp_v[$__tmcp_x.Name] = $__tmcp_x.Value
    if ($__tmcp_x.Value -is [string] -or $__tmcp_x.Value -is [ValueType]) { $__tmcp_shown[$__tmcp_x.Name] = "$($__tmcp_x.Value)" }
    elseif ($__tmcp_x.Value -is [System.Collections.IEnumerable] -or $__tmcp_x.Value -is [System.Management.Automation.PSCustomObject]) { try { $__tmcp_l[$__tmcp_x.Name] = ConvertTo-Json -InputObject $__tmcp_x.Value -Compress -Depth 2 -WarningAction SilentlyContinue } catch { } }
  }
  $__tmcp_f = @{}; Get-ChildItem Function: | Where-Object { $__tmcp_functions[$_.Name] -ne "$($_.Definition)" } | ForEach-Object { $__tmcp_f[$_.Name] = "$($_.Definition)" }
  $__tmcp_a = @{}; Get-Alias | Where-Object { $__tmcp_aliases[$_.Name] -ne $_.Definition } | ForEach-Object { $__tmcp_a[$_.Name] = $_.Definition }
  $__tmcp_e = @{}; Get-ChildItem Env: | ForEach-Object { $__tmcp_e[$_.Name] = $_.Value }
  $__tmcp_out = @{
    cwd = (Get-Location -PSProvider FileSystem).ProviderPath; variables = $__tmcp_shown; lists = $__tmcp_l; functions = $__tmcp_f; aliases = $__tmcp_a; env = $__tmcp_e; lost = @($__tmcp_lost); base = $__tmcp_start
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
      variables: both(data.env, { ...data.variables, ...Object.fromEntries(Object.entries(data.lists ?? {}).map(([n, v]) => [n, inOrder(v)])) }),
      functions: data.functions ?? {},
      aliases: Object.fromEntries(Object.entries(data.aliases ?? {})),
      script: data.script,
      lost: data.lost ?? [],
      ...(data.base ? { base: { variables: data.base, functions: {}, aliases: {}, settings: [], options: [] } } : {}),
    };
  },
};

/** $env:X and $X are two. Where there are both, the first is called so. */
function both(env = {}, own) {
  const names = new Set(Object.keys(own).map((n) => n.toLowerCase()));
  return { ...Object.fromEntries(Object.entries(env).map(([n, v]) => [names.has(n.toLowerCase()) ? `env:${n}` : n, v])), ...own };
}

/**
 * What PSSerializer has written, so that the same is the same: tables sorted,
 * and what it says once and refers to later said each time. What is left of it
 * is of no use but to be compared.
 */
export function comparable(xml) {
  if (!xml) return null;
  const root = { name: '', attrs: '', inner: [], text: '' };
  const byId = {};
  const open = [root];
  for (const [, end, name, attrs, single, text] of xml.matchAll(/<(\/?)([\w]+)((?:\s+[\w:]+="[^"]*")*)\s*(\/?)>([^<]*)/g)) {
    if (end) { if (open.length > 1) open.pop(); open.at(-1).text += ''; continue; }
    const node = { name, attrs: attrs.replace(/ RefId="\d+"/, '').trim(), inner: [], text, ref: / RefId="(\d+)"/.exec(attrs)?.[1] };
    if (node.ref && /^(Obj|TN)$/.test(name)) byId[`${name} ${node.ref}`] = node;
    open.at(-1).inner.push(node);
    if (!single) open.push(node);
  }
  const written = new Map();
  const write = (node, within) => {
    const target = node.name === 'Ref' ? byId[`Obj ${node.ref}`] : node.name === 'TNRef' ? byId[`TN ${node.ref}`] : null;
    if (target) return within.includes(target) ? `(up ${within.length - within.indexOf(target)})` : write(target, within);
    if (written.has(node)) return written.get(node);
    const inner = node.inner.map((n) => write(n, [...within, node]));
    if (/^(DCT|Props|MS)$/.test(node.name)) inner.sort();
    const out = `(${node.name} ${node.attrs} ${JSON.stringify(node.text.trim() ? node.text : '')}${inner.join('')})`;
    written.set(node, out);
    return out;
  };
  return write(root, []);
}

/** The tables of PowerShell are in another order every time it runs. */
function inOrder(json) {
  const sort = (v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sort(x)])) : v);
  try { return JSON.stringify(sort(JSON.parse(json))); } catch { return json; }
}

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
