import type { GameState } from './jeopardyTypes';

// Deliberate Load/Import only. Hydration continues to resume the saved game.
// Keep all content, settings and scores, including fields unknown to this version.
export function freshBoardLoad(state: GameState): GameState {
  return {
    ...state,
    categories: state.categories.map(category => ({
      ...category,
      questions: category.questions.map(question => ({ ...question, answered: false, revealed: false })),
    })),
  };
}
