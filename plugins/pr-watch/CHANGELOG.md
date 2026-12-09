# Changelog

## 0.3.12

- System notifications are silent by default. The new `Notification sound` option, under `/plugin` > pr-watch > configure, plays the sound again.

## 0.3.11

- The notification title names the event after its icon, in place of `pr-watch`: `⏳ Awaiting approval · repo#45`, with the detail (`prod`, `by bob`, `with main`) as the message. Without `pr-watch` the title fits the macOS banner, which cut titles longer than about 40 characters.

## 0.3.10

- System notifications start the title with a color icon for the event: ❌ failed, ⚠️ conflict, ⏳ awaiting approval, ✋ changes requested, 🔀 merged, ✅ shipped, 🚫 abandoned and 🔄 any other change (`all` level). The monochrome symbol left the message, and the merge notification had none.
- A merge conflict is its own notification (`conflict with main`), sent once when it appears, instead of showing up as `✗ failed: conflict` like a broken build.

## 0.3.9

- The PR number, check names and the overview's plan, task and PR labels are buttons that open their page, not terminal hyperlinks. In a terminal without hyperlink support (such as herdr), the hyperlink fell back to the text followed by the full URL, which wrapped the PR column over several lines. The PR number and the plan id are no longer bold: Claude Code 2.1.292 takes only a text label on a button.
- Opening is stricter: a URL opens only when it is `http` or `https`, and on Windows through `rundll32 url.dll,FileProtocolHandler` instead of `cmd /c start`, which would run whatever follows an `&` in a check's URL. The PLANS spec and task files open in a text editor (`open -t` on macOS), only when the file resolves, symlinks followed, to a `.md` inside the resolved `docs/prd`; anything else shows a toast instead.
- Button keys carry their place (PR, check name and its repeat count, plan and task), so two checks with the same URL (Codecov's patch and project) or a PR covering two tasks no longer share a key, and a new check arriving does not move a focused key to another check; `✓ mark done` in the PLANS section had the same clash.

## 0.3.8

- The prompt-stash chip is back on the band's header line, shorter (`✎ N`), so pressing it opens the stashed prompt list again.

## 0.3.7

- The `✎ N stashed` chip is gone from the band: prompt-stash 0.2.0 shows its count at the end of the prompt's hint line instead, so pr-watch no longer reads anything from it.

## 0.3.6

- GitHub: a merged PR whose repo has no checks (no workflow and no app posting statuses) finishes as `no checks found` 15 minutes after the merge, not 6 hours. GitHub creates the merge commit's checks within seconds; the 6 hours stay for Azure DevOps pipelines.
- Order: open PRs come before merged PRs that are only waiting for post-merge checks, so a new PR is no longer pushed off the band by a row of merged ones. Failures and pending reviews stay on top whatever the phase.

## 0.3.5

- With the prompt-stash plugin installed, `✎ N stashed` on the band's header line counts this project's stashed prompt drafts and opens its list; no extra line, and nothing changes without it.

## 0.3.4

- `investigate` keeps the CI's failure text in a fenced block marked as untrusted data, so text from a PR's build output is not read as instructions.
- README: install with `/plugin marketplace add` and `/plugin install pr-watch@agent-kit`, minimum Claude Code version and supported systems.

## 0.3.3

- Focus (`◎ focus`, `/pr-watch focus [on|off]`): the band keeps only PRs that need you and hides green checks; the rest fold into one line of counts.

## 0.3.2

- The task label shows in every band style, not only in the table; cards and trail also get the mark done line.

## 0.3.1

- Each session saves its own list, so parallel sessions no longer drop each other's PRs.
- A PR watched before the session finished starting belongs to the session.
- Lists of sessions idle for 14 days are removed; a PR not checked yet never counts as idle.
- Several PRs per command (`/pr-watch 101 102,103`) and an expandable detail line with the full title, repo and branches.
- `/pr-watch clear-all`, `/pr-watch mine` scoped to the session repo, `/pr-watch help`.
- Several spec tasks per PR (`TASK-001+1`), marked done together.
- Every PR created in the session is caught, across repos and output formats; the table fits narrow terminals.
- The TASK column fits `TASK-001+1` without touching REPO.

## 0.3.0

First public version. Changes made while the version stayed at 0.3.0 are in the git history.
