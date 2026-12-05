const { execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Windows' `clip` reads stdin as the OEM console codepage (cp936 on zh-CN,
// cp1252 on en-US), so an API key or URL containing anything outside ASCII
// arrives mangled — and the user pastes garbage into the tool config. PowerShell's
// Set-Clipboard takes .NET strings, and reading a UTF-8 file avoids both the
// console codepage and command-line quoting entirely.
function copyWindows(text) {
  const file = path.join(
    os.tmpdir(),
    `9router-clip-${process.pid}-${Date.now()}.txt`
  );
  try {
    // 0600: the temp file holds an API key. The default mode leaves it readable
    // by every other user of the machine (Windows inherits the directory ACL).
    const fd = fs.openSync(file, "wx", 0o600);
    try {
      fs.writeFileSync(fd, text, { encoding: "utf8" });
    } finally {
      fs.closeSync(fd);
    }
    // Double any single quote so a temp path can never break out of the literal.
    const psPath = file.replace(/'/g, "''");
    execSync(
      `powershell -NoProfile -NonInteractive -Command ` +
      `"[IO.File]::ReadAllText('${psPath}', [Text.Encoding]::UTF8) | Set-Clipboard"`,
      { windowsHide: true, stdio: "ignore", timeout: 8000 }
    );
    return true;
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(file); } catch { /* already gone */ }
  }
}

// Kept as the documented fallback: `clip` still handles pure-ASCII text, which is
// what most of these values (URLs, keys) are.
function copyWindowsClip(text) {
  try {
    execSync("clip", { input: text, windowsHide: true, timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Copy text to clipboard based on OS
 * @param {string} text - Text to copy
 * @returns {boolean} Success status
 */
function copyToClipboard(text) {
  try {
    const platform = process.platform;

    if (platform === "darwin") {
      execSync("pbcopy", { input: text });
    } else if (platform === "win32") {
      return copyWindows(String(text)) || copyWindowsClip(String(text));
    } else {
      // Linux - try xclip first, then xsel
      try {
        execSync("xclip -selection clipboard", { input: text });
      } catch {
        execSync("xsel --clipboard --input", { input: text });
      }
    }
    return true;
  } catch (error) {
    return false;
  }
}

module.exports = { copyToClipboard };
