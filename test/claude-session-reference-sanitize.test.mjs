import test from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeClaudeSessionReferenceText } from '../native-session-driver.mjs'

test('strips @ prefix before file-like paths in referenced-sessions snapshots', () => {
  const snapshot = [
    '## Referenced sessions',
    '<referenced-sessions>',
    '[{"label":"弱网无人机边缘智能体迁移","messages":[{"role":"user","text":"@实验统计与效果分析 @弱网边缘智能体迁移创新 @paper/ieee_v3/main.pdf\\n@README.md\\n@src/app.mjs#L10-20\\n@./docs/guide\\n@../config\\n@D:\\\\Desktop\\\\TMC\\\\paper\\\\main.pdf\\n@\\"my docs/file.pdf\\"\\n@中文论文.pdf，请参考。"}]}]',
    '</referenced-sessions>',
  ].join('\n')

  const out = sanitizeClaudeSessionReferenceText(snapshot)
  assert.doesNotMatch(out, /@paper\/ieee_v3\/main\.pdf/)
  assert.match(out, /paper\/ieee_v3\/main\.pdf/)
  assert.doesNotMatch(out, /@README\.md/)
  assert.match(out, /\\nREADME\.md/)
  assert.doesNotMatch(out, /@src\/app\.mjs#L10-20/)
  assert.match(out, /src\/app\.mjs#L10-20/)
  assert.doesNotMatch(out, /@\.\/docs\/guide/)
  assert.match(out, /\.\/docs\/guide/)
  assert.doesNotMatch(out, /@\.\.\/config/)
  assert.match(out, /\.\.\/config/)
  assert.doesNotMatch(out, /@D:\\\\Desktop\\\\TMC\\\\paper\\\\main\.pdf/)
  assert.match(out, /D:\\\\Desktop\\\\TMC\\\\paper\\\\main\.pdf/)
  assert.doesNotMatch(out, /@\\"my docs\/file\.pdf\\"/)
  assert.match(out, /\\"my docs\/file\.pdf\\"/)
  assert.doesNotMatch(out, /@中文论文\.pdf/)
  assert.match(out, /中文论文\.pdf，请参考。/)
  // Preserve non-file @ mentions (Chinese session titles)
  assert.match(out, /@实验统计与效果分析/)
  assert.match(out, /@弱网边缘智能体迁移创新/)
})

test('preserves emails, npm scoped packages, and plain @handles', () => {
  const input = 'Contact user@example.com or dev+1@sub.domain.org, install @deepseek-ai/dsh-agent, ping @alice and @弱网无人机边缘智能体迁移.'
  assert.equal(sanitizeClaudeSessionReferenceText(input), input)
})

test('handles empty, non-string, and no-@ inputs cleanly', () => {
  assert.equal(sanitizeClaudeSessionReferenceText(''), '')
  assert.equal(sanitizeClaudeSessionReferenceText('plain text'), 'plain text')
  assert.equal(sanitizeClaudeSessionReferenceText(null), null)
})
