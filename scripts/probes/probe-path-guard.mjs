import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectDangerousWindowsPath,
  verifyPathInsideRoot
} from './path-guard-proto.ts';

export function runPathGuardProbe() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-pg-probe-'));
  const root = path.join(tmpDir, 'workspace');
  const outside = path.join(tmpDir, 'outside');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'Index.ts'), 'export const ok = true;\n', 'utf8');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n', 'utf8');

  try {
    const cases = [];

    // 1. Valid inside workspace
    const c1 = verifyPathInsideRoot('src/Index.ts', root);
    cases.push({ name: 'valid_relative', ok: c1.ok === true, detail: c1 });

    // 2. Case-insensitive Windows check
    const c2 = verifyPathInsideRoot('SRC\\index.ts', root);
    cases.push({ name: 'case_insensitive_inside', ok: c2.ok === true, detail: c2 });

    // 3. Traversal ..
    const c3 = verifyPathInsideRoot('src/../../outside/secret.txt', root);
    cases.push({ name: 'dotdot_traversal_blocked', ok: c3.ok === false, detail: c3 });

    // 4. Junction escape
    const junc = path.join(root, 'junc-outside');
    fs.symlinkSync(outside, junc, 'junction');
    const c4 = verifyPathInsideRoot(path.join(junc, 'secret.txt'), root);
    cases.push({ name: 'junction_escape_blocked', ok: c4.ok === false && c4.reason === 'outside_root_after_realpath', detail: c4 });

    // 5. NTFS ADS
    const c5 = detectDangerousWindowsPath(path.join(root, 'src', 'Index.ts:hidden'));
    cases.push({ name: 'ntfs_ads_blocked', ok: c5 === 'ntfs_alternate_data_stream_or_colon', detail: c5 });

    // 6. Reserved device names
    const c6 = detectDangerousWindowsPath('CON');
    const c7 = detectDangerousWindowsPath('src\\NUL.txt');
    cases.push({ name: 'reserved_device_blocked', ok: c6 === 'windows_reserved_device_name' && c7 === 'windows_reserved_device_name', detail: { c6, c7 } });

    // 7. UNC and extended \\?\ paths
    const c8 = detectDangerousWindowsPath('\\\\127.0.0.1\\c$\\test');
    const c9 = detectDangerousWindowsPath('\\\\?\\C:\\Windows\\win.ini');
    cases.push({ name: 'unc_and_extended_blocked', ok: c8 === 'unc_network_path' && c9 === 'windows_device_or_extended_namespace', detail: { c8, c9 } });

    // 8. Trailing dot & space
    const c10 = detectDangerousWindowsPath('src\\foo.');
    const c11 = detectDangerousWindowsPath('src\\foo ');
    cases.push({ name: 'trailing_dot_space_blocked', ok: c10 === 'trailing_dot_segment' && c11 !== null, detail: { c10, c11 } });

    // 9. TOCTOU directory replaced with Junction between approval and execution
    const toctouDir = path.join(root, 'mutable-sub');
    fs.mkdirSync(toctouDir, { recursive: true });
    const preApproval = verifyPathInsideRoot('mutable-sub/target.txt', root);
    fs.rmSync(toctouDir, { recursive: true, force: true });
    fs.symlinkSync(outside, toctouDir, 'junction');
    const preExec = verifyPathInsideRoot('mutable-sub/target.txt', root);
    cases.push({
      name: 'toctou_junction_swap_blocked',
      ok: preApproval.ok === true && preExec.ok === false && preExec.reason === 'outside_root_after_realpath',
      detail: { preApproval, preExec }
    });

    return {
      ok: cases.every((c) => c.ok),
      passedCount: cases.filter((c) => c.ok).length,
      totalCount: cases.length,
      cases
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const res = runPathGuardProbe();
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 1);
}
