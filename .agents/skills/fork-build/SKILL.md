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
4. Download the `lantern-windows-nsis` artifact to a local directory (for example `D:\Downloads\Lantern` or `dist\installer`):
   ```powershell
   & "C:\Users\Daoxian\.gemini\config\plugins\github\skills\github\scripts\gh.cmd" run download <run-id> -R lightingtime/lantern -n lantern-windows-nsis -D D:\Downloads\Lantern
   ```
5. Report the downloaded `.exe` path and run URL to the user.
