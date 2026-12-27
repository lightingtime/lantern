---
name: fork-build
description: Trigger the Windows NSIS build workflow on lightingtime/lantern, wait for it to finish, and download the latest installer locally.
---

# Fork Windows Build

Use `.github/workflows/fork-windows-build.yml` on `lightingtime/lantern` to compile the Windows NSIS installer on GitHub Actions and download it locally.

## Steps

1. Confirm all intended changes are committed and pushed to the target branch (typically `main`) on `origin` (`lightingtime/lantern`).
2. Trigger the workflow using the GitHub plugin's `gh.cmd`:
   ```powershell
   & "C:\Users\Daoxian\.gemini\config\plugins\github\skills\github\scripts\gh.cmd" workflow run fork-windows-build.yml -R lightingtime/lantern --ref main
   ```
3. Locate the new run ID and watch it until completion:
   ```powershell
   & "C:\Users\Daoxian\.gemini\config\plugins\github\skills\github\scripts\gh.cmd" run list -R lightingtime/lantern --workflow fork-windows-build.yml --limit 3 --json databaseId,headSha,status,conclusion,createdAt
   & "C:\Users\Daoxian\.gemini\config\plugins\github\skills\github\scripts\gh.cmd" run watch <run-id> -R lightingtime/lantern --exit-status
   ```
4. Download the `lantern-windows-nsis` artifact to a local directory (for example `dist\installer`):
   ```powershell
   Remove-Item -Force -ErrorAction SilentlyContinue dist\installer\*.exe
   & "C:\Users\Daoxian\.gemini\config\plugins\github\skills\github\scripts\gh.cmd" run download <run-id> -R lightingtime/lantern -n lantern-windows-nsis -D dist\installer
   ```
5. Run silent install (with `BypassSandbox: true`, after ensuring `lantern.exe` is closed), verify the installed binary timestamp, and silently delete the downloaded installer:
   ```powershell
   Start-Process -FilePath "d:\Projects\EnglishBookReader\dist\installer\Lantern_<version>_x64-setup.exe" -ArgumentList "/S" -Wait
   Get-Item "$env:LOCALAPPDATA\Lantern\lantern.exe" | Select-Object FullName, Length, LastWriteTime
   Remove-Item -Force -Recurse -ErrorAction SilentlyContinue dist\installer
   ```
6. Report the installed binary verification and run URL to the user.
