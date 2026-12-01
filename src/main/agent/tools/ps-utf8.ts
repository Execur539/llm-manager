/**
 * Output as UTF-8 from a Windows PowerShell child.
 *
 * Windows PowerShell 5.1 writes to a pipe in the console's legacy OEM code page, and Node decodes
 * what it reads as UTF-8, so anything outside ASCII (a registered-trademark sign in an installed
 * program's name, an en dash in a window title, a non-English file name) reached the model as
 * replacement characters or question marks. Every place that runs `powershell.exe` and reads its
 * output starts the script with this.
 */
export const PS_UTF8_OUTPUT =
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $OutputEncoding = [Console]::OutputEncoding; '

/** The script, preceded by the statement that makes its output UTF-8. */
export function withUtf8Output(script: string): string {
  return PS_UTF8_OUTPUT + script
}
