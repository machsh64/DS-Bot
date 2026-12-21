import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const installerNsh = readFileSync(new URL('../build/installer.nsh', import.meta.url), 'utf8')
const templateDir = new URL('../node_modules/app-builder-lib/templates/nsis/', import.meta.url)
const installerNsi = readFileSync(new URL('installer.nsi', templateDir), 'utf8')
const installSectionNsh = readFileSync(new URL('installSection.nsh', templateDir), 'utf8')
const nsisTargetJs = readFileSync(new URL('../node_modules/app-builder-lib/out/targets/nsis/NsisTarget.js', import.meta.url), 'utf8')

function macroBody(name) {
  const match = new RegExp(`^!macro ${name}\\r?\\n([\\s\\S]*?)^!macroend`, 'm').exec(installerNsh)
  assert.ok(match, `installer.nsh must define !macro ${name}`)
  return match[1]
}

function stripComments(block) {
  return block
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith(';') && !line.startsWith('#'))
    .join('\n')
}

describe('Windows post-update shortcut icon refresh in installer.nsh (#3581)', () => {
  test('upstream electron-builder template guarantees shortcut vars and customInstall placement before StartApp', () => {
    assert.match(installerNsi, /^Var newStartMenuLink$/m)
    assert.match(installerNsi, /^Var newDesktopLink$/m)
    assert.match(nsisTargetJs, /APP_ID:\s*appInfo\.id/)
    assert.match(nsisTargetJs, /APP_DESCRIPTION:\s*appInfo\.description/)

    const extractIdx = installSectionNsh.indexOf('!insertmacro installApplicationFiles')
    const desktopIdx = installSectionNsh.indexOf('!insertmacro addDesktopLink')
    const customIdx = installSectionNsh.indexOf('!insertmacro customInstall')
    const startIdx = installSectionNsh.indexOf('!insertmacro doStartApp')
    assert.ok(extractIdx > 0 && extractIdx < desktopIdx && desktopIdx < customIdx && customIdx < startIdx)
  })

  test('customInstall refreshes Shell icon cache via non-blocking SHChangeNotify after rollback cleanup', () => {
    const body = macroBody('customInstall')
    const rollbackIdx = body.indexOf('rollbackCleanupDone:')
    assert.ok(rollbackIdx >= 0, 'customInstall must keep rollbackCleanupDone label')
    const afterRollback = stripComments(body.slice(rollbackIdx))

    // Standard Win32 SHCNE_ASSOCCHANGED (0x08000000) + SHCNF_IDLIST (0) with NULL pointers.
    assert.match(afterRollback, /System::Call\s+'shell32::SHChangeNotify\(i 0x08000000, i 0, p 0, p 0\)'/)

    // Per-item SHCNE_UPDATEITEM (0x00002000) + SHCNF_PATHW|SHCNF_FLUSHNOWAIT (0x3005) via register w r0
    // (safe for spaces/quotes in custom install paths and never blocks like bare SHCNF_FLUSH=0x1000).
    assert.match(afterRollback, /StrCpy \$0 "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"[\s\S]*?System::Call\s+'shell32::SHChangeNotify\(i 0x00002000, i 0x3005, w r0, p 0\)'/)
    assert.doesNotMatch(afterRollback, /SHChangeNotify\([^)]*0x100[0-5]/i, 'must not use blocking SHCNF_FLUSH without NOWAIT')

    // Silent installer safety: never show UI or abort from icon refresh.
    assert.doesNotMatch(afterRollback, /\b(?:MessageBox|Abort|Quit|SetErrorLevel)\b/i)
  })

  test('customInstall re-binds existing Start Menu and Desktop shortcuts on update without recreating deleted ones', () => {
    const body = macroBody('customInstall')
    const rollbackIdx = body.indexOf('rollbackCleanupDone:')
    const afterRollback = stripComments(body.slice(rollbackIdx))

    // Must gate re-binding behind ${isUpdated}, ${isNoDesktopShortcut} (for desktop), and ${FileExists} on each shortcut.
    assert.match(afterRollback, /\$\{If\} \$\{isUpdated\}/)
    assert.match(afterRollback, /SetOutPath "\$INSTDIR"/)
    assert.match(afterRollback, /\$\{If\} \$newStartMenuLink != ""\s+\$\{AndIf\} \$\{FileExists\} "\$newStartMenuLink"\s+CreateShortCut "\$newStartMenuLink" "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" "" "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" 0 "" "" "\$\{APP_DESCRIPTION\}"\s+ClearErrors\s+WinShell::SetLnkAUMI "\$newStartMenuLink" "\$\{APP_ID\}"/)
    assert.match(afterRollback, /\$\{IfNot\} \$\{isNoDesktopShortcut\}\s+\$\{If\} \$newDesktopLink != ""\s+\$\{AndIf\} \$\{FileExists\} "\$newDesktopLink"\s+CreateShortCut "\$newDesktopLink" "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" "" "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" 0 "" "" "\$\{APP_DESCRIPTION\}"\s+ClearErrors\s+WinShell::SetLnkAUMI "\$newDesktopLink" "\$\{APP_ID\}"/)

    // Must also emit SHCNE_UPDATEITEM for existing Start Menu and Desktop .lnk files.
    assert.match(afterRollback, /StrCpy \$0 "\$newStartMenuLink"\s+System::Call\s+'shell32::SHChangeNotify\(i 0x00002000, i 0x3005, w r0, p 0\)'/)
    assert.match(afterRollback, /StrCpy \$0 "\$newDesktopLink"\s+System::Call\s+'shell32::SHChangeNotify\(i 0x00002000, i 0x3005, w r0, p 0\)'/)
  })

  test('makensis -WX compiles customInstall (including APP_ID/APP_DESCRIPTION shortcut branches) in Unicode mode with zero warnings when makensis is installed', (t) => {
    try {
      execFileSync('makensis', ['-VERSION'], { stdio: 'ignore' })
    } catch {
      t.skip('makensis not installed in this environment')
      return
    }
    const workDir = mkdtempSync(join(tmpdir(), 'dsb-nsis-icon-check-'))
    const includePath = fileURLToPath(new URL('../build/installer.nsh', import.meta.url))
    try {
      // 1) Minimal build (without APP_ID/APP_DESCRIPTION) compiles cleanly.
      const minimalNsi = join(workDir, 'icon-check-minimal.nsi')
      writeFileSync(minimalNsi, [
        'Unicode true',
        'Name "DS Bot Icon Check Minimal"',
        `OutFile "${join(workDir, 'inst-icon-check-minimal.exe')}"`,
        '!include "LogicLib.nsh"',
        '!define APP_EXECUTABLE_FILENAME "DS Bot.exe"',
        '!define UNINSTALL_FILENAME "Uninstall DS Bot.exe"',
        '!define INSTALL_REGISTRY_KEY "Software\\test-dsbot"',
        '!define isUpdated `"" == ""`',
        '!define isNoDesktopShortcut `"" == "1"`',
        'LangString uninstallFailed 0 "Uninstall failed"',
        `!include "${includePath}"`,
        '!insertmacro customHeader',
        'Function .onInit',
        '  !insertmacro customInit',
        'FunctionEnd',
        'Function handleUninstallCheck',
        '  !insertmacro customUnInstallCheck',
        '  !insertmacro customUnInstallCheckCurrentUser',
        'FunctionEnd',
        'Section',
        '  Call handleUninstallCheck',
        '  !insertmacro customInstall',
        'SectionEnd',
      ].join('\n'))
      execFileSync('makensis', ['-WX', '-INPUTCHARSET', 'UTF8', minimalNsi], { stdio: 'pipe' })

      // 2) Full production-symbol build (APP_ID, APP_DESCRIPTION, $newStartMenuLink, $newDesktopLink,
      //    ${isNoDesktopShortcut}) compiles every shortcut re-bind and SHChangeNotify branch with zero warnings.
      //    Replace WinShell::SetLnkAUMI (bundled inside electron-builder's nsis-resources) with a 2-arg stub
      //    macro in a temporary copy so makensis validates all syntax, registers, and stack balance.
      const stubbedNsh = join(workDir, 'installer-stubbed.nsh')
      const replaced = installerNsh.replace(/WinShell::SetLnkAUMI/g, '!insertmacro dsbStubSetLnkAUMI')
      assert.notEqual(replaced, installerNsh, 'expected WinShell::SetLnkAUMI calls in installer.nsh')
      writeFileSync(stubbedNsh, replaced)

      const fullNsi = join(workDir, 'icon-check-full.nsi')
      writeFileSync(fullNsi, [
        'Unicode true',
        'Name "DS Bot Icon Check Full"',
        `OutFile "${join(workDir, 'inst-icon-check-full.exe')}"`,
        '!include "LogicLib.nsh"',
        '!define APP_EXECUTABLE_FILENAME "DS Bot.exe"',
        '!define UNINSTALL_FILENAME "Uninstall DS Bot.exe"',
        '!define INSTALL_REGISTRY_KEY "Software\\test-dsbot"',
        '!define APP_ID "io.github.fei2411.dsbot"',
        '!define APP_DESCRIPTION "DS Bot desktop app"',
        '!define isUpdated `"" == ""`',
        '!define isNoDesktopShortcut `"" == "1"`',
        'Var newStartMenuLink',
        'Var newDesktopLink',
        '!macro dsbStubSetLnkAUMI lnk aumi',
        '  Push "${lnk}"',
        '  Push "${aumi}"',
        '  Pop $R0',
        '  Pop $R0',
        '!macroend',
        'LangString uninstallFailed 0 "Uninstall failed"',
        `!include "${stubbedNsh}"`,
        '!insertmacro customHeader',
        'Function .onInit',
        '  !insertmacro customInit',
        'FunctionEnd',
        'Function handleUninstallCheck',
        '  !insertmacro customUnInstallCheck',
        '  !insertmacro customUnInstallCheckCurrentUser',
        'FunctionEnd',
        'Section',
        '  StrCpy $newStartMenuLink "$SMPROGRAMS\\DS Bot.lnk"',
        '  StrCpy $newDesktopLink "$DESKTOP\\DS Bot.lnk"',
        '  Call handleUninstallCheck',
        '  !insertmacro customInstall',
        'SectionEnd',
      ].join('\n'))
      execFileSync('makensis', ['-WX', '-INPUTCHARSET', 'UTF8', fullNsi], { stdio: 'pipe' })
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  })
})
