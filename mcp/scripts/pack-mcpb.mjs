import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mcpRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const pkg = JSON.parse(readFileSync(path.join(mcpRoot, 'package.json'), 'utf8'));
const version = pkg.version || '0.1.0';
const outFile = path.join(mcpRoot, `webpage2pdf-mcp-${version}.mcpb`);

if (!existsSync(path.join(mcpRoot, 'dist', 'index.js'))) {
  throw new Error('dist/index.js missing — run npm run build first');
}

const stage = mkdtempSync(path.join(os.tmpdir(), 'webpage2pdf-mcpb-'));
console.log('Staging MCPB bundle in:', stage);

try {
  const copyList = ['dist', 'manifest.json', 'package.json', 'icon.png', 'README.md', 'llms-install.md', 'LICENSE'];
  for (const rel of copyList) {
    const src = path.join(mcpRoot, rel);
    if (!existsSync(src)) throw new Error(`Required MCPB file missing: ${rel}`);
    cpSync(src, path.join(stage, rel), { recursive: true });
  }
  if (existsSync(path.join(mcpRoot, 'package-lock.json'))) {
    cpSync(path.join(mcpRoot, 'package-lock.json'), path.join(stage, 'package-lock.json'));
  }

  console.log('Installing production dependencies (--omit=dev)...');
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmCmd, ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: stage,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });

  // Smoke-check staged standalone binary
  const verOut = execFileSync(process.execPath, [path.join(stage, 'dist', 'index.js'), '--version'], {
    encoding: 'utf8',
  }).trim();
  if (verOut !== version) {
    throw new Error(`Staged version mismatch: expected ${version}, got ${verOut}`);
  }

  // Create deterministic .mcpb zip archive with forward slashes using Python zipfile
  rmSync(outFile, { force: true });
  const py = `
import os, sys, zipfile
stage, out_zip = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out_zip, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for root, dirs, files in os.walk(stage):
        dirs.sort()
        files.sort()
        for fn in files:
            full = os.path.join(root, fn)
            rel = os.path.relpath(full, stage).replace('\\\\', '/')
            if rel.startswith('package-lock.json'):
                continue
            zf.write(full, rel)
print('Packed', out_zip)
`;
  const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
  execFileSync(pyCmd, ['-c', py, stage, outFile], { stdio: 'inherit' });

  const sizeMb = (statSync(outFile).size / (1024 * 1024)).toFixed(2);
  console.log(`Created ${outFile} (${sizeMb} MB)`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
