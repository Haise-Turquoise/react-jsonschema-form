import fs from 'node:fs';
const target = JSON.parse(fs.readFileSync(new URL('./target.json', import.meta.url)));
if (
  target.repository !== 'Haise-Turquoise/react-jsonschema-form' ||
  !Number.isSafeInteger(target.pullRequest) ||
  target.pullRequest < 1
) {
  throw new Error('Set the authorized fork PR and frozen SHAs before running');
}
for (const key of ['head', 'base', 'merge', 'tree']) {
  if (!/^[a-f0-9]{40}$/.test(target[key] ?? '')) throw new Error('Missing frozen ' + key);
}
const response = await fetch(`https://api.github.com/repos/${target.repository}/pulls/${target.pullRequest}`, {
  headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json' },
});
if (!response.ok) throw new Error('Cannot verify fork PR: ' + response.status);
const pr = await response.json();
if (
  pr.head.repo.full_name !== target.repository ||
  pr.base.repo.full_name !== target.repository ||
  pr.base.ref !== 'main' ||
  pr.state !== 'open' ||
  pr.head.sha !== target.head ||
  pr.base.sha !== target.base ||
  pr.merge_commit_sha !== target.merge
) {
  throw new Error('Fork PR input has changed; freeze the new CI input before running consumers');
}
fs.appendFileSync(process.env.GITHUB_OUTPUT, `merge=${target.merge}\nbase=${target.base}\n`);
console.log(JSON.stringify(target));
