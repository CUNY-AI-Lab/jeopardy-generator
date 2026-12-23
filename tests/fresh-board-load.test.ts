import test from 'node:test';
import assert from 'node:assert/strict';
import { freshBoardLoad } from '../src/freshBoardLoad';
import { initializeCategories, initializePlayers } from '../src/jeopardyDefaults';

test('deliberate loading clears only clue play flags, retaining scores, custom content, references and settings', () => {
  const state: any = { categories: initializeCategories(), players: initializePlayers(), currentPlayer: 2,
    finalJeopardyActive: false, buzzerRoomCode: 'ABC123', buzzerAppliedEvents: ['ABC123:receipt'],
    referenceMaterials: [{ id: 'reference', name: 'Custom reading', text: 'Verbatim material', kind: 'text' }],
    customSetting: { theme: 'custom', futureField: true }, finalRound: { category: 'Custom final', clue: 'Custom final clue', response: 'Custom final response' } };
  state.players[0].score = 1400; state.players[1].score = -600;
  state.categories.forEach((category: any, ci: number) => {
    category.title = `Custom ${ci}`; category.source = `Category source ${ci}`;
    category.questions.forEach((q: any, qi: number) => Object.assign(q, {
      text: `Clue ${ci}:${qi}`, answer: `Response ${ci}:${qi}`, answered: qi % 2 === 0, revealed: true,
      source: { title: 'Source', excerpt: `Excerpt ${ci}:${qi}` }, approved: true, customField: ['keep', ci, qi],
    }));
  });
  const before = JSON.parse(JSON.stringify(state));
  const loaded = freshBoardLoad(state);
  assert.equal(loaded.categories.flatMap(c => c.questions).length, 30);
  assert.ok(loaded.categories.every(c => c.questions.every(q => q.answered === false && q.revealed === false)));
  const expected = JSON.parse(JSON.stringify(before));
  expected.categories.forEach((c: any) => c.questions.forEach((q: any) => { q.answered = false; q.revealed = false; }));
  assert.deepEqual(loaded, expected);
  assert.deepEqual(state, before, 'loading must not mutate a stored board or the prior game');
  assert.deepEqual(freshBoardLoad(loaded), loaded, 'repeated deliberate loads are stable');
  assert.deepEqual(JSON.parse(JSON.stringify(loaded)).players.map((p: any) => p.score), [1400, -600, 0]);
});
