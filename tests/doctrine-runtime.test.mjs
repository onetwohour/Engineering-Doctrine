import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { __test } from '../scripts/doctrine-runtime.mjs';

const {
  hasShellControlSyntax,
  gitSubcommands,
  gitMutation,
  gitWorkingTreeMutation,
  gitMetadataOnly,
  verificationKind,
  shellKnownReadOnly,
  shellEffect,
  shellPersistentMutation,
  mutationClassification,
  applicableSkillsForTool,
  repoWideScope,
  validatePreflightVerdict,
  validateCompletionVerdict,
  extractPolicyVerdict,
  stateSnapshotForVerifier,
  TRANSCRIPT_CHUNK_BYTES,
  transcriptRecordsFromEnd,
  activeRecords,
} = __test;

const runtimePath = fileURLToPath(new URL('../scripts/doctrine-runtime.mjs', import.meta.url));
const repoRoot = path.dirname(path.dirname(runtimePath));
const pluginRoot = path.join(repoRoot, 'plugin');

function runRuntime(mode, input, stateDir) {
  return spawnSync(process.execPath, [runtimePath, mode], {
    cwd: repoRoot,
    env: { ...process.env, ENGINEERING_DOCTRINE_STATE_DIR: stateDir },
    input: `${JSON.stringify(input)}\n`,
    encoding: 'utf8',
  });
}

function tempStateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'engineering-doctrine-test-'));
}

function runRegisteredHooks(event, matched, input, stateDir) {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'));
  return (hooks[event] ?? [])
    .filter(({ matcher = '' }) => new RegExp(matcher).test(matched))
    .flatMap(entry => entry.hooks)
    .map(({ command, args }) => {
      const result = spawnSync(command, args.map(arg => arg.replace('${CLAUDE_PLUGIN_ROOT}', pluginRoot)), {
        env: { ...process.env, ENGINEERING_DOCTRINE_STATE_DIR: stateDir },
        input: `${JSON.stringify(input)}\n`,
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    });
}

function writeTranscript(t, content) {
  const dir = tempStateDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, content);
  return file;
}

const jsonl = records => records.map(record => `${JSON.stringify(record)}\n`).join('');
const ownerPrompt = text => ({ type: 'user', message: { role: 'user', content: text } });
const toolResult = text => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: text }] },
});
const deliveredSkill = name => ({
  type: 'api-request-blob',
  message: { role: 'user', content: [{ type: 'text', text: `Base directory for this skill: /plugin/skills/${name}\n` }] },
});
const contextReset = { type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'SessionStart' } };

test('compound read-only shell stays read-only but is not automatic verification evidence', () => {
  for (const command of [
    'pytest || true',
    'git status | cat',
    'cd src && ls',
    'rg TODO . | head',
  ]) {
    assert.equal(hasShellControlSyntax(command), true);
    assert.equal(verificationKind(command), null);
    assert.equal(shellKnownReadOnly(command), true, command);
    assert.equal(shellEffect(command), 'READ_ONLY', command);
    assert.equal(shellPersistentMutation(command), false, command);
  }
});

test('compound git working-tree mutation remains a mutation', () => {
  const command = 'git status && git reset --hard HEAD';
  assert.deepEqual(gitSubcommands(command), ['status', 'reset']);
  assert.equal(gitMutation(command), true);
  assert.equal(gitWorkingTreeMutation(command), true);
  assert.equal(gitMetadataOnly(command), false);
  assert.equal(shellEffect(command), 'MUTATION');
  const classified = mutationClassification('Bash', { command });
  assert.equal(classified.effect, 'MUTATION');
  assert.equal(classified.persistent, true);
  assert.equal(classified.reviewAffecting, true);
  assert.equal(classified.verificationAffecting, true);
  assert.equal(classified.targetKnown, false);
  assert.equal(classified.kind, 'vcs-working-tree');
});

test('git global options including -C do not corrupt subcommand classification', () => {
  for (const command of [
    'git -C repo status',
    'git --no-pager -C repo diff --stat',
    'git -C repo -c color.ui=false status',
    'git --git-dir=.git --work-tree=. status',
  ]) {
    assert.equal(gitSubcommands(command).length, 1, command);
    assert.equal(shellKnownReadOnly(command), true, command);
    assert.equal(shellEffect(command), 'READ_ONLY', command);
    assert.equal(shellPersistentMutation(command), false, command);
  }
  assert.deepEqual(gitSubcommands('git -C repo rev-parse --show-toplevel'), ['rev-parse']);
  assert.deepEqual(gitSubcommands('git -C repo reset --hard HEAD'), ['reset']);
  assert.equal(shellEffect('git -C repo reset --hard HEAD'), 'MUTATION');
});

test('simple git metadata mutations remain distinct from content mutations', () => {
  for (const command of ['git add file.txt', 'git commit -m test', 'git branch topic', 'git tag v1']) {
    assert.equal(gitMutation(command), true);
    assert.equal(gitMetadataOnly(command), true);
    const classified = mutationClassification('Bash', { command });
    assert.equal(classified.persistent, true);
    assert.equal(classified.reviewAffecting, false);
    assert.equal(classified.verificationAffecting, false);
  }
  assert.equal(gitMetadataOnly('git add file.txt && git status'), true);
});

test('standalone verification is recognized but mutation-flavored verification is not', () => {
  assert.equal(verificationKind('pytest tests/test_auth.py'), 'test');
  assert.equal(verificationKind('npm run lint'), 'lint');
  assert.equal(verificationKind('tsc --noEmit'), 'typecheck');
  assert.equal(verificationKind('npm run build'), 'build');
  assert.equal(verificationKind('eslint . --fix'), null);
  assert.equal(verificationKind('jest -u'), null);
  assert.equal(shellEffect('eslint . --fix'), 'MUTATION');
  assert.equal(shellEffect('jest -u'), 'MUTATION');
});

test('unknown shell effects conservatively invalidate review and verification', () => {
  const command = 'python -c "open(\'src/x\', \'w\').write(\'x\')"';
  assert.equal(shellKnownReadOnly(command), false);
  assert.equal(shellEffect(command), 'UNKNOWN');
  const classified = mutationClassification('Bash', { command });
  assert.equal(classified.effect, 'UNKNOWN');
  assert.equal(classified.persistent, true);
  assert.equal(classified.reviewAffecting, true);
  assert.equal(classified.verificationAffecting, true);
  assert.equal(classified.kind, 'possible-shell-mutation');
});

test('shell command text is not evidence that a verifier ran', () => {
  for (const command of [
    'echo cargo test',
    'printf "pytest --all"',
    'python -c "print(\'pytest\')"',
    'node -e "console.log(\'cargo test\')"',
    'bash -c "cargo test"',
    'true',
  ]) assert.equal(verificationKind(command), null, command);

  assert.equal(verificationKind('env RUST_LOG=info cargo test --workspace'), 'test');
  assert.equal(verificationKind('python -m unittest discover -s tests'), 'test');
  assert.equal(verificationKind('cargo clippy --all-targets'), 'lint');
  assert.equal(verificationKind('npm run test:unit'), 'test');
  assert.equal(verificationKind('node --test tests/*.test.mjs'), 'test');
  assert.equal(verificationKind('cargo test && echo done'), null);
});

test('PostToolUse records verifications only with an observed exit status', () => {
  const stateDir = tempStateDir();
  const base = { session_id: 'verification-evidence', prompt_id: 'p', cwd: repoRoot,
                 tool_name: 'Bash', tool_input: { command: 'cargo test' } };
  for (const [id, response] of [
    ['unknown', { stdout: 'ok' }],
    ['failed', { exit_code: 2, stdout: 'fail' }],
    ['passed', { exit_code: 0, stdout: 'ok' }],
  ]) {
    const result = runRuntime('post-tool', { ...base, tool_use_id: id, tool_response: response }, stateDir);
    assert.equal(result.status, 0, result.stderr);
  }
  const pointer = path.join(stateDir, 'verification-evidence');
  const files = ['p.json'];
  assert.ok(files.length, 'session state must have been written');
  const state = JSON.parse(fs.readFileSync(path.join(pointer, files[0]), 'utf8'));
  const checks = state.verifications.slice(-3);
  assert.deepEqual(checks.map(x => [x.success, x.observedExitCode]),
                   [[false, null], [false, 2], [true, 0]]);
  assert.ok(checks.every(x => /command-exit-only/.test(x.proofScope)));
});

test('scope helper recognizes repository-wide scope', () => {
  assert.equal(repoWideScope(['src/auth']), false);
  assert.equal(repoWideScope(['.']), true);
  assert.equal(repoWideScope(['src', '.']), true);
});

test('preflight schema rejects traversal and unknown skills', () => {
  const manifest = { names: ['change-governance', 'implementation', 'verification-and-evidence'] };
  const base = {
    phase: 'PRE_CHANGE',
    status: 'PASS',
    mode: 'NORMAL_DEVELOPMENT',
    migration: false,
    confidence: 'high',
    scope_roots: ['src'],
    architecture_reasons: [],
    concerns: [],
    applicable_skills: [],
    recommended_verification_kinds: ['test'],
    summary: 'ok',
  };
  assert.equal(validatePreflightVerdict(base, manifest), null);
  assert.match(validatePreflightVerdict({ ...base, scope_roots: ['../src'] }, manifest), /scope_roots/);
  assert.match(validatePreflightVerdict({ ...base, applicable_skills: ['invented'] }, manifest), /unknown skill/);
  assert.match(validatePreflightVerdict({ ...base, status: 'CONCERNS' }, manifest), /requires at least one concrete concern/);
});

test('completion PASS requires current successful cited evidence', () => {
  const state = {
    verificationRevision: 2,
    preflight: { recommended_verification_kinds: ['test'] },
    verifications: [
      { kind: 'test', success: true, verificationRevision: 1, toolUseId: 'old' },
      { kind: 'test', success: true, verificationRevision: 2, toolUseId: 'new' },
    ],
  };
  const pass = {
    phase: 'COMPLETION',
    status: 'PASS',
    mode_consistent: true,
    scope_consistent: true,
    verification_adequate: true,
    review_adequate: true,
    claims_bounded: true,
    evidence_tool_use_ids: ['new'],
    missing_verification: [],
    material_findings: [],
    summary: 'done',
  };
  assert.equal(validateCompletionVerdict(pass, state), null);
  assert.match(validateCompletionVerdict({ ...pass, evidence_tool_use_ids: ['old'] }, state), /stale/);
});

test('policy verdict extraction ignores braces inside JSON strings', () => {
  const value = extractPolicyVerdict('prefix ENGINEERING_DOCTRINE_POLICY_V1\n{"phase":"PRE_CHANGE","summary":"{ok}"}\n');
  assert.deepEqual(value, { phase: 'PRE_CHANGE', summary: '{ok}' });
});

test('skill routing preserves policy and multi-agent semantics', () => {
  const manifest = { names: ['change-governance', 'agentic-execution'] };
  assert.deepEqual(
    applicableSkillsForTool('Agent', { subagent_type: 'worker' }, manifest),
    ['agentic-execution'],
  );
  assert.deepEqual(
    applicableSkillsForTool('Agent', { subagent_type: 'engineering-doctrine:doctrine-policy-verifier' }, manifest),
    [],
  );
});

test('PreToolUse never emits a permission denial, even without PRE_CHANGE', () => {
  const stateDir = tempStateDir();
  const result = runRuntime('pre-tool', {
    session_id: 's1',
    prompt_id: 'p1',
    cwd: repoRoot,
    tool_name: 'Edit',
    tool_use_id: 'edit-1',
    tool_input: { file_path: 'src/example.js', old_string: 'a', new_string: 'b' },
  }, stateDir);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.trim(), 'expected advisory context');
  const output = JSON.parse(result.stdout.trim());
  assert.equal(output.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(Object.hasOwn(output.hookSpecificOutput, 'permissionDecision'), false);
  assert.equal(Object.hasOwn(output.hookSpecificOutput, 'permissionDecisionReason'), false);
  assert.match(output.hookSpecificOutput.additionalContext, /Relevant doctrine skills/);
});

test('identical runtime notice is injected only once per context epoch', () => {
  const stateDir = tempStateDir();
  const input = {
    session_id: 's-dedupe',
    prompt_id: 'p-dedupe',
    cwd: repoRoot,
    tool_name: 'Edit',
    tool_use_id: 'edit-dedupe',
    tool_input: { file_path: 'src/example.js', old_string: 'a', new_string: 'b' },
  };
  const first = runRuntime('pre-tool', input, stateDir);
  const second = runRuntime('pre-tool', { ...input, tool_use_id: 'edit-dedupe-2' }, stateDir);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.trim());
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, '');
});

test('git -C read-only command passes PreToolUse without false mutation advisory', () => {
  const stateDir = tempStateDir();
  const result = runRuntime('pre-tool', {
    session_id: 's2',
    prompt_id: 'p2',
    cwd: repoRoot,
    tool_name: 'Bash',
    tool_use_id: 'bash-1',
    tool_input: { command: 'git -C . status --short' },
  }, stateDir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('reading a transcript from its end yields every complete record, newest first', t => {
  const chunk = TRANSCRIPT_CHUNK_BYTES;
  const records = [0, 1, chunk - 1, chunk, chunk + 1, 7, 3 * chunk].map((bytes, index) => ({
    index,
    text: '가'.repeat(Math.floor(bytes / 3)) + 'x'.repeat(bytes % 3),
  }));
  const complete = `${jsonl(records.slice(0, 3))}\nnot json\n${jsonl(records.slice(3))}`;
  for (const partial of ['', '{', '{"', '{"i']) {
    const file = writeTranscript(t, complete + partial);
    assert.deepEqual([...transcriptRecordsFromEnd(file)], [...records].reverse(), `partial line: ${partial}`);
  }

  assert.deepEqual([...transcriptRecordsFromEnd(writeTranscript(t, '{"a":1}\n{"a":2}'))], [{ a: 2 }, { a: 1 }]);
  assert.deepEqual([...transcriptRecordsFromEnd(writeTranscript(t, ''))], []);
  assert.deepEqual([...transcriptRecordsFromEnd(path.join(repoRoot, 'missing.jsonl'))], []);
  assert.deepEqual([...transcriptRecordsFromEnd('')], []);
});

test('finding the active window does not read the history before it', t => {
  const history = jsonl(Array.from({ length: 4 }, () => toolResult('x'.repeat(TRANSCRIPT_CHUNK_BYTES))));
  const active = [ownerPrompt('latest request'), toolResult('ok'), deliveredSkill('implementation')];
  const file = writeTranscript(t, history + jsonl(active));

  const { mock } = t.mock.method(fs, 'readSync');
  assert.deepEqual(activeRecords(file).reverse(), active);
  const bytesRead = mock.calls.reduce((sum, call) => sum + call.result, 0);
  assert.ok(bytesRead <= jsonl(active).length + TRANSCRIPT_CHUNK_BYTES, `read ${bytesRead} of ${fs.statSync(file).size} bytes`);
});

test('PreToolUse treats a skill as loaded only while its content is in the active window', t => {
  const loaded = [ownerPrompt('first'), deliveredSkill('change-governance'), deliveredSkill('implementation')];
  for (const [name, records, advised] of [
    ['delivered after the last prompt', loaded, false],
    ['followed by a new prompt', [...loaded, ownerPrompt('second')], true],
    ['followed by a context reset', [...loaded, contextReset], true],
  ]) {
    const result = runRuntime('pre-tool', {
      session_id: 's-window',
      prompt_id: 'p-window',
      cwd: repoRoot,
      tool_name: 'Edit',
      tool_use_id: 'edit-window',
      tool_input: { file_path: 'src/example.js', old_string: 'a', new_string: 'b' },
      transcript_path: writeTranscript(t, jsonl(records)),
    }, tempStateDir());
    assert.equal(result.status, 0, result.stderr);
    assert.equal(/Relevant doctrine skills/.test(result.stdout), advised, name);
  }
});

test('policy verifier snapshot recovers the last owner prompt from the parent transcript', t => {
  const result = runRuntime('verifier-context', {
    session_id: 's-owner',
    prompt_id: 'p-owner',
    cwd: repoRoot,
    agent_type: 'engineering-doctrine:doctrine-policy-verifier',
    agent_id: 'agent-owner',
    transcript_path: writeTranscript(t, jsonl([
      ownerPrompt('first'), ownerPrompt('latest request'), toolResult('ok'), contextReset,
    ])),
  }, tempStateDir());
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /"ownerPrompt": "latest request"/);
});

test('policy verdict is recorded only when the verifier transcript shows its request and an inspection', t => {
  const inspection = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'r', name: 'Read', input: {} }] } };
  const verdict = {
    phase: 'PRE_CHANGE',
    status: 'PASS',
    mode: 'NORMAL_DEVELOPMENT',
    migration: false,
    confidence: 'high',
    scope_roots: ['src'],
    architecture_reasons: [],
    concerns: [],
    applicable_skills: [],
    recommended_verification_kinds: ['test'],
    summary: 'ok',
  };
  for (const [name, records, recorded] of [
    ['requested and inspected', [ownerPrompt('PRE_CHANGE'), inspection], true],
    ['the first request decides the phase', [ownerPrompt('PRE_CHANGE'), inspection, ownerPrompt('COMPLETION')], true],
    ['not inspected', [ownerPrompt('PRE_CHANGE')], false],
    ['not requested', [ownerPrompt('review this'), inspection], false],
  ]) {
    const stateDir = tempStateDir();
    const base = {
      session_id: 's-verdict',
      prompt_id: 'p-verdict',
      cwd: repoRoot,
      agent_type: 'engineering-doctrine:doctrine-policy-verifier',
      agent_id: 'agent-verdict',
    };
    let result = runRuntime('verifier-context', base, stateDir);
    assert.equal(result.status, 0, result.stderr);
    result = runRuntime('subagent-stop', {
      ...base,
      agent_transcript_path: writeTranscript(t, jsonl(records)),
      last_assistant_message: `ENGINEERING_DOCTRINE_POLICY_V1\n${JSON.stringify(verdict)}`,
    }, stateDir);
    assert.equal(result.status, 0, result.stderr);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 's-verdict', 'p-verdict.json'), 'utf8'));
    assert.equal(state.preflight?.phase === 'PRE_CHANGE', recorded, `${name}: ${result.stderr}`);
  }
});

test('Stop and TaskCompleted never block after mutation', () => {
  const stateDir = tempStateDir();
  const base = { session_id: 's3', prompt_id: 'p3', cwd: repoRoot };
  let result = runRuntime('prompt', { ...base, prompt: 'change a file' }, stateDir);
  assert.equal(result.status, 0, result.stderr);
  result = runRuntime('post-tool', {
    ...base,
    tool_name: 'Edit',
    tool_use_id: 'edit-2',
    tool_input: { file_path: 'src/example.js', old_string: 'a', new_string: 'b' },
    tool_response: 'ok',
  }, stateDir);
  assert.equal(result.status, 0, result.stderr);

  for (const mode of ['stop', 'task-completed']) {
    result = runRuntime(mode, base, stateDir);
    assert.equal(result.status, 0, `${mode}: ${result.stderr}`);
    assert.equal(result.stdout, '', mode);
    assert.doesNotMatch(result.stderr, /block|gate/i, mode);
  }
});

test('the verifier gets the kernel and its execution record as separate strings within the hook output limit', t => {
  const stateDir = tempStateDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true }));
  const input = { session_id: 's-limit', prompt_id: 'p-limit', cwd: repoRoot, transcript_path: '' };
  const contexts = agentType => runRegisteredHooks('SubagentStart', agentType, { ...input, agent_id: 'a', agent_type: agentType }, stateDir)
    .map(stdout => JSON.parse(stdout).hookSpecificOutput.additionalContext);
  const kernel = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'runtime', 'subagent-start.json'), 'utf8')).hookSpecificOutput.additionalContext;
  runRuntime('prompt', { ...input, prompt: 'Fix the retry bug.' }, stateDir);

  const delivered = contexts('engineering-doctrine:doctrine-policy-verifier');
  for (const { length } of delivered) assert.ok(length <= 10_000, `${length} characters`);
  assert.ok(delivered.includes(kernel));
  assert.ok(delivered.some(context => context.includes('"ownerPrompt": "Fix the retry bug."')));
  assert.deepEqual(contexts('general-purpose'), [kernel]);
});

const ruleFile = (skill, id) => path.join(pluginRoot, 'skills', skill, 'rules', `${id}.md`);
const ruleBody = (skill, id) => fs.readFileSync(ruleFile(skill, id), 'utf8').trim();
const toolUse = (name, input) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name, input }] } });
const boundary = { type: 'system', subtype: 'compact_boundary' };
const sessionContext = content => ({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'SessionStart', content } });

function contextsAfter(t, source, records, agentRecords) {
  const stateDir = tempStateDir();
  const transcript = writeTranscript(t, jsonl(records));
  const agent = path.join(path.dirname(transcript), path.basename(transcript, '.jsonl'), 'subagents', 'agent-a1.jsonl');
  if (agentRecords) {
    fs.mkdirSync(path.dirname(agent), { recursive: true });
    fs.writeFileSync(agent, jsonl(agentRecords));
  }
  t.after(() => fs.rmSync(stateDir, { recursive: true }));
  const kernel = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'runtime', 'session-start.json'), 'utf8')).hookSpecificOutput.additionalContext;
  return runRegisteredHooks('SessionStart', source, { session_id: 's-compact', cwd: repoRoot, source, transcript_path: transcript, ...(agentRecords && { agent_id: 'a1' }) }, stateDir)
    .filter(Boolean)
    .map(stdout => JSON.parse(stdout).hookSpecificOutput.additionalContext)
    .filter(context => context !== kernel);
}

test('compaction restores the rule files that were in context', t => {
  const records = [
    toolUse('Read', { file_path: ruleFile('version-control', 'version-control.authority') }),
    boundary,
    toolUse('Read', { file_path: ruleFile('implementation', 'scope.root-cause').replaceAll('/', '\\') }),
    toolUse('Bash', { command: 'cd "/c/plugin/skills" && cat planning/rules/{workflow.plan,requirements.core}.md' }),
    toolResult('see skills/implementation/rules/comments.core.md'),
    toolUse('Agent', { prompt: 'Read skills/implementation/rules/comments.core.md first' }),
  ];
  const [restored, ...others] = contextsAfter(t, 'compact', records);
  assert.equal(others.length, 0);
  assert.ok(restored.includes(ruleBody('implementation', 'scope.root-cause')));
  assert.ok(restored.includes(ruleBody('planning', 'workflow.plan')));
  assert.ok(restored.includes(ruleBody('planning', 'requirements.core')));
  assert.ok(!restored.includes('version-control.authority.md'), 'dropped by an earlier compaction');
  assert.ok(!restored.includes('comments.core.md'), 'mentioned, never read');

  const [again] = contextsAfter(t, 'compact', [boundary, sessionContext(['unrelated', restored])]);
  assert.equal(again, restored, 'a second compaction keeps what the first one restored');
  assert.deepEqual(contextsAfter(t, 'compact', [ownerPrompt('hello')]), []);
  assert.deepEqual(contextsAfter(t, 'resume', records), []);
});

test('a compacted subagent gets back the rule files that it read itself', t => {
  const read = (skill, id) => [toolUse('Read', { file_path: ruleFile(skill, id) })];
  const [restored] = contextsAfter(t, 'compact', read('planning', 'workflow.plan'), read('implementation', 'scope.root-cause'));
  assert.ok(restored.includes(ruleBody('implementation', 'scope.root-cause')));
  assert.ok(!restored.includes('workflow.plan.md'));
});

test('rule files over the hook output limit are named instead of restored', t => {
  const files = fs.readdirSync(path.join(pluginRoot, 'skills')).flatMap(skill => fs.readdirSync(path.join(pluginRoot, 'skills', skill, 'rules')).map(name => [skill, name.slice(0, -3)]));
  const [restored] = contextsAfter(t, 'compact', files.map(file => toolUse('Read', { file_path: ruleFile(...file) })));
  assert.ok(restored.length <= 10_000, `${restored.length} characters`);
  for (const [skill, id] of files) assert.ok(restored.includes(`${skill}/rules/${id}.md`), id);
  assert.ok(restored.includes(ruleBody(...files.at(-1))), 'the last file read comes first');

  const korean = ['human-facing-output', 'language.korean'];
  const [besideLongFile] = contextsAfter(t, 'compact', [['implementation', 'scope.root-cause'], korean].map(file => toolUse('Read', { file_path: ruleFile(...file) })));
  assert.ok(ruleBody(...korean).length > 10_000);
  assert.ok(besideLongFile.includes(ruleBody('implementation', 'scope.root-cause')));
  assert.ok(besideLongFile.includes('human-facing-output/rules/language.korean.md'));
});

test('optional verifier snapshot is compact and bounded', () => {
  const huge = 'x'.repeat(10_000);
  const state = {
    protocolVersion: 5,
    policyProtocol: 1,
    sessionId: 's',
    promptId: 'p',
    cwd: repoRoot,
    ownerPrompt: 'inspect this change',
    mutationCount: 80,
    reviewRevision: 80,
    verificationRevision: 80,
    mutations: Array.from({ length: 80 }, (_, i) => ({ seq: i, reviewRevision: i, verificationRevision: i, tool: 'Bash', path: null, targetKnown: false, kind: 'shell-mutation', command: huge, toolUseId: `m${i}` })),
    verifications: Array.from({ length: 80 }, (_, i) => ({ kind: 'test', command: huge, success: true, reviewRevision: i, verificationRevision: i, output: huge, toolUseId: `v${i}` })),
    failures: Array.from({ length: 40 }, (_, i) => ({ tool: 'Bash', command: huge, verificationKind: 'test', reviewRevision: i, verificationRevision: i, error: huge, interrupted: false, toolUseId: `f${i}` })),
    advisories: [],
    preflight: null,
    completion: null,
  };
  const snapshot = stateSnapshotForVerifier(state, { transcript_path: '' });
  assert.ok(snapshot.length < 50_000, `snapshot too large: ${snapshot.length}`);
  const parsed = JSON.parse(snapshot);
  assert.equal(parsed.mutations.length, 12);
  assert.equal(parsed.verifications.length, 12);
  assert.equal(parsed.failures.length, 6);
});

test('generated policy surface has no runtime permission gate', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../plugin/doctrine/projection-map.json', import.meta.url), 'utf8'));
  const policy = JSON.parse(fs.readFileSync(new URL('../plugin/doctrine/policy-runtime.json', import.meta.url), 'utf8'));
  const hooks = JSON.parse(fs.readFileSync(new URL('../plugin/hooks/hooks.json', import.meta.url), 'utf8'));
  const plugin = JSON.parse(fs.readFileSync(new URL('../plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8'));
  const verifier = fs.readFileSync(new URL('../plugin/agents/doctrine-policy-verifier.md', import.meta.url), 'utf8');

  assert.equal(plugin.version, '1.1.2');
  assert.equal(policy.enforcement, undefined);
  assert.ok(manifest.attention.routing);
  assert.equal(manifest.attention.blocking, undefined);
  assert.equal(manifest.attention.advisory, undefined);
  assert.equal(hooks.hooks.Stop, undefined);
  assert.equal(hooks.hooks.TaskCompleted, undefined);
  assert.equal(/^skills:/m.test(verifier), false, 'policy verifier must not preload the full doctrine skill set');

  for (const name of ['change-governance', 'agentic-execution', 'persistent-knowledge']) {
    assert.ok(manifest.skills[name], `missing canonical skill ${name}`);
  }
  const ids = new Set(manifest.rules.map(rule => rule.id));
  for (const id of ['architecture.mode-routing', 'architecture.bootstrap', 'architecture.change', 'architecture.migration', 'agentic.execution', 'knowledge.derived']) {
    assert.ok(ids.has(id), `missing canonical rule ${id}`);
  }
});
