import dynamic from 'next/dynamic';
import ArcadeHeader from './ArcadeHeader';
import React, { useCallback, memo, useEffect, useRef, useState } from 'react';

import { apiFetch } from './apiClient';
import { freshBoardLoad } from './freshBoardLoad';
import { initializeCategories, initializePlayers } from './jeopardyDefaults';
import { logBadResponse, validateQuestionRule } from './questionValidation';
import FinalJeopardy from './FinalJeopardy';
import CategoryTitle from './CategoryTitle';
import { BuzzerSetup, BuzzerDock, useBuzzerHost } from './BuzzerHost';
import type {
  BoardGenerationResult,
  BoardMetadata,
  Category,
  GameState,
  IncorrectPlayers,
  Player,
  Question,
  Rating,
  StoredBoard,
  StoredBoardSummary,
} from './jeopardyTypes';

const AISettingsModal = dynamic(() => import('./AISettingsModal'));

interface ActiveBoard extends StoredBoardSummary {
  savedSnapshot: string;
}

type BoardSaveState = 'idle' | 'saving' | 'saved' | 'error' | 'conflict';

const DEFAULT_BOARD_METADATA: BoardMetadata = {
  schemaVersion: 1,
  source: 'manual',
};

function gameStateSnapshot(gameState: GameState): string {
  return JSON.stringify(gameState);
}

function boardData(gameState: GameState) {
  return {
    gameState,
    version: '2.0',
  };
}

function boardWriteBody(
  name: string,
  gameState: GameState,
  metadata: BoardMetadata,
  expectedRevision?: number,
) {
  return {
    name,
    board_data: boardData(gameState),
    source: metadata.source,
    ai_provider: metadata.provider || null,
    ai_model: metadata.model || null,
    metadata,
    schema_version: metadata.schemaVersion,
    ...(expectedRevision === undefined ? {} : { expected_revision: expectedRevision }),
  };
}

function suggestedBoardName(metadata: BoardMetadata): string {
  if (metadata.source === 'generated' && metadata.topics?.length) {
    return `${metadata.topics.slice(0, 2).join(' & ')} Jeopardy`;
  }
  if (metadata.source === 'imported') return 'Imported Board';
  if (metadata.source === 'generated') {
    return `Generated Board ${new Date().toLocaleDateString()}`;
  }
  return 'My Jeopardy Board';
}

async function responseError(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string };
    return body.error || fallback;
  } catch {
    return fallback;
  }
}

function getPasswordStrength(pw: string): { score: number; label: string; color: string } {
  let score = 0;
  if (pw.length >= 8) score++;
  if (pw.length >= 12) score++;
  if (/[A-Z]/.test(pw)) score++;
  if (/[0-9]/.test(pw)) score++;
  if (/[^A-Za-z0-9]/.test(pw)) score++;
  if (score <= 1) return { score, label: 'Weak', color: '#ef4444' };
  if (score === 2) return { score, label: 'Fair', color: '#f97316' };
  if (score === 3) return { score, label: 'Good', color: '#eab308' };
  if (score === 4) return { score, label: 'Strong', color: '#22c55e' };
  return { score, label: 'Very Strong', color: '#00e5ff' };
}

const QuestionCell = memo(function QuestionCell({
  question,
  category,
  categoryIndex,
  questionIndex,
  showEditor,
  onSelect,
  onEdit,
}: {
  question: Question;
  category: Category;
  categoryIndex: number;
  questionIndex: number;
  showEditor: boolean;
  onSelect: (ci: number, qi: number) => void;
  onEdit: (ci: number, qi: number) => void;
}) {
  return (
    <div
      className={`question-cell ${question.answered ? 'answered' : ''} ${showEditor ? 'editable' : ''} ${question.dailyDouble && question.revealed ? 'daily-double' : ''}`}
      onClick={() => showEditor ? onEdit(categoryIndex, questionIndex) : onSelect(categoryIndex, questionIndex)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          showEditor ? onEdit(categoryIndex, questionIndex) : onSelect(categoryIndex, questionIndex);
        }
      }}
      role="button"
      data-clue-key={`${categoryIndex}:${questionIndex}`}
      tabIndex={0}
      aria-label={`${category.title} for $${question.value}${question.answered ? ', answered' : ''}`}
    >
      <div className="question-value-container">
        {question.answered && !showEditor ? '' : (
          <>
            {`$${question.value}`}
            {question.dailyDouble && !question.answered && showEditor && (
              <div className="daily-double-indicator">DD</div>
            )}
            {showEditor && category.difficultyAdjustments && category.difficultyAdjustments[question.value] !== 0 && (
              <div className={`difficulty-indicator ${category.difficultyAdjustments[question.value] > 0 ? 'harder' : 'easier'}`}>
                {category.difficultyAdjustments[question.value] > 0 ? '↑' : '↓'}
                {Math.abs(category.difficultyAdjustments[question.value])}
              </div>
            )}
          </>
        )}
        {showEditor && <div className="edit-icon">✏️</div>}
      </div>
    </div>
  );
});

export default function JeopardyGame() {
  const importFileRef = useRef<HTMLInputElement>(null);
  const closeOtherMenus = (event: React.SyntheticEvent<HTMLDetailsElement>) => {
    if (!event.currentTarget.open) return;
    event.currentTarget.parentElement?.querySelectorAll<HTMLDetailsElement>('.control-menu[open]').forEach(menu => {
      if (menu !== event.currentTarget) menu.open = false;
    });
  };
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => document.querySelectorAll<HTMLDetailsElement>('.control-menu[open]').forEach(menu => {
      if (!menu.contains(event.target as Node)) menu.open = false;
    });
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, []);
  // Game state
  // Player count state
  const [playerCount, setPlayerCount] = useState<number>(3);
  
  const [gameState, setGameState] = useState<GameState>({
    categories: initializeCategories(),
    players: initializePlayers(playerCount),
    currentPlayer: 0,
    finalJeopardyActive: false
  });
  
  // UI state
  const [selectedQuestion, setSelectedQuestion] = useState<{categoryIndex: number, questionIndex: number} | null>(null);
  const [showAnswer, setShowAnswer] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [gameTheme, setGameTheme] = useState('standard');
  const [incorrectPlayers, setIncorrectPlayers] = useState<IncorrectPlayers>({});
  const [dailyDoubleWager, setDailyDoubleWager] = useState<number | null>(null);
  const [showDailyDoubleWager, setShowDailyDoubleWager] = useState(false);
  const buzzer = useBuzzerHost(gameState, setGameState, selectedQuestion);
  const cluePanelRef = useRef<HTMLDivElement>(null);
  const closingClue = useRef(false);
  const outsidePress = useRef(false);
  const [clueCloseError, setClueCloseError] = useState('');
  const resetClueView = useCallback(() => {
    outsidePress.current = false;
    setSelectedQuestion(null);
    setShowAnswer(false);
    setIncorrectPlayers({});
    setDailyDoubleWager(null);
    setShowDailyDoubleWager(false);
    setClueCloseError('');
  }, []);
  const dismissClue = useCallback(async () => {
    if (closingClue.current) return;
    closingClue.current = true;
    setClueCloseError('');
    try {
      if (!await buzzer.dismissClue()) {
        setClueCloseError('Could not close the buzzers. Try again.');
        return;
      }
      resetClueView();
    } finally { closingClue.current = false; }
  }, [buzzer.dismissClue, resetClueView]);
  const onOutsidePress = (event: React.PointerEvent<HTMLDivElement>) => {
    outsidePress.current = event.target === event.currentTarget;
    if (outsidePress.current) event.preventDefault();
  };
  const onOutsideClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || !outsidePress.current) return;
    event.preventDefault();
    event.stopPropagation();
    outsidePress.current = false;
    void dismissClue();
  };
  
  
  // Board editing state
  const [showEditor, setShowEditor] = useState(false);
  const [editingCategory, setEditingCategory] = useState<{index: number, title: string} | null>(null);
  const [editingQuestion, setEditingQuestion] = useState<{
    categoryIndex: number,
    questionIndex: number,
    text: string,
    answer: string,
    value: number,
    dailyDouble?: boolean
  } | null>(null);
  
  // Auth + boards state
  const [authUser, setAuthUser] = useState<{
    userId: number;
    username: string;
    email?: string | null;
  } | null>(null);
  const [showAuth, setShowAuth] = useState(false);
  const [hydrating, setHydrating] = useState(true);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [authUsername, setAuthUsername] = useState('');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authPasswordConfirm, setAuthPasswordConfirm] = useState('');
  const [authError, setAuthError] = useState('');
  const [authLoading, setAuthLoading] = useState(false);
  const [showBoards, setShowBoards] = useState(false);
  const [boards, setBoards] = useState<StoredBoardSummary[]>([]);
  const [boardsLoading, setBoardsLoading] = useState(false);
  const [saveBoardName, setSaveBoardName] = useState('');
  const [showSaveBoard, setShowSaveBoard] = useState(false);
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [activeBoard, setActiveBoard] = useState<ActiveBoard | null>(null);
  const [draftMetadata, setDraftMetadata] = useState<BoardMetadata>(DEFAULT_BOARD_METADATA);
  const [boardSaveState, setBoardSaveState] = useState<BoardSaveState>('idle');
  const [pendingGeneratedSave, setPendingGeneratedSave] = useState(false);
  const activeBoardRef = useRef<ActiveBoard | null>(null);
  const saveInFlightRef = useRef(false);

  // Player management state
  const [showPlayerSettings, setShowPlayerSettings] = useState(false);
  const [editingPlayers, setEditingPlayers] = useState<Player[]>([]);
  const [tempPlayerCount, setTempPlayerCount] = useState(playerCount);

  const selectedClueKey = selectedQuestion ? `${selectedQuestion.categoryIndex}:${selectedQuestion.questionIndex}` : null;
  useEffect(() => {
    if (!selectedClueKey) return;
    const opener = document.querySelector<HTMLElement>(`[data-clue-key="${selectedClueKey}"]`);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    cluePanelRef.current?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = previousOverflow;
      opener?.focus({ preventScroll: true });
    };
  }, [selectedClueKey]);
  useEffect(() => {
    if (!selectedClueKey || buzzer.showSetup || showSettings || showAuth || showBoards || showSaveBoard || showPlayerSettings || editingCategory || editingQuestion) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        void dismissClue();
      }
      if (event.key === 'Tab') {
        const controls = Array.from(document.querySelectorAll<HTMLElement>('.question-content button, .question-content input, .question-content select, .question-content textarea, .buzzer-dock button'))
          .filter(element => !element.matches(':disabled') && element.getClientRects().length > 0);
        const first = controls[0], last = controls[controls.length - 1];
        if (!first) { event.preventDefault(); cluePanelRef.current?.focus(); return; }
        const active = document.activeElement;
        if (event.shiftKey && (active === first || !controls.includes(active as HTMLElement))) {
          event.preventDefault(); last.focus();
        } else if (!event.shiftKey && (active === last || !controls.includes(active as HTMLElement))) {
          event.preventDefault(); first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [selectedClueKey, dismissClue, buzzer.showSetup, showSettings, showAuth, showBoards, showSaveBoard, showPlayerSettings, editingCategory, editingQuestion]);

  useEffect(() => {
    activeBoardRef.current = activeBoard;
  }, [activeBoard]);

  const applyGameState = useCallback((nextState: GameState) => {
    setGameState(nextState);
    resetClueView();
  }, [resetClueView]);

  const rememberBoard = useCallback((board: StoredBoardSummary) => {
    setBoards((current) => {
      const remaining = current.filter(({ id }) => id !== board.id);
      return [board, ...remaining].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    });
  }, []);

  // `sent` is the state as it was when the save left, taken before the request. Reading the
  // state afterwards would count edits made during the save as already saved.
  const activateStoredBoard = useCallback((board: StoredBoard, state: GameState, sent: string = gameStateSnapshot(state)) => {
    const { board_data: _boardData, ...summary } = board;
    setActiveBoard({ ...summary, savedSnapshot: sent });
    if(typeof window!=='undefined')history.replaceState(null,'','/?work='+encodeURIComponent(board.id));
    setDraftMetadata(board.metadata);
    setPendingGeneratedSave(false);
    rememberBoard(summary);
  }, [rememberBoard]);

  const createStoredBoard = useCallback(async (
    name: string,
    state: GameState,
    metadata: BoardMetadata,
  ): Promise<StoredBoard | null> => {
    if (saveInFlightRef.current) return null;
    saveInFlightRef.current = true;
    setBoardSaveState('saving');
    const sent = gameStateSnapshot(state);
    try {
      const response = await apiFetch('/api/boards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(boardWriteBody(name, state, metadata)),
      });
      if (!response.ok) {
        setSaveStatus(await responseError(response, 'Failed to save board'));
        setBoardSaveState('error');
        return null;
      }

      const board = (await response.json()) as StoredBoard;
      activateStoredBoard(board, state, sent);
      setBoardSaveState('saved');
      setSaveStatus('Saved');
      return board;
    } catch {
      setSaveStatus('Board storage is unavailable');
      setBoardSaveState('error');
      return null;
    } finally {
      saveInFlightRef.current = false;
    }
  }, [activateStoredBoard]);

  const persistActiveBoard = useCallback(async (
    name: string,
    state: GameState,
    metadata: BoardMetadata,
  ): Promise<StoredBoard | null> => {
    const current = activeBoardRef.current;
    if (!current || saveInFlightRef.current) return null;
    const sent = gameStateSnapshot(state);

    saveInFlightRef.current = true;
    setBoardSaveState('saving');
    try {
      const response = await apiFetch(`/api/boards/${current.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(boardWriteBody(name, state, metadata, current.revision)),
      });
      if (response.status === 409) {
        setSaveStatus(await responseError(response, 'This board changed in another session'));
        setBoardSaveState('conflict');
        return null;
      }
      if (!response.ok) {
        setSaveStatus(await responseError(response, 'Failed to update board'));
        setBoardSaveState('error');
        return null;
      }

      const board = (await response.json()) as StoredBoard;
      activateStoredBoard(board, state, sent);
      setBoardSaveState('saved');
      setSaveStatus('Saved');
      return board;
    } catch {
      setSaveStatus('Board storage is unavailable');
      setBoardSaveState('error');
      return null;
    } finally {
      saveInFlightRef.current = false;
    }
  }, [activateStoredBoard]);

  // Restore before enabling play so an existing board cannot be overwritten by defaults.
  useEffect(() => {
    let active=true;
    (async()=>{
      const session=await apiFetch('/api/auth/me');
      if(session.ok&&active)setAuthUser(await session.json());
      const work=new URLSearchParams(location.search).get('work');
      if(work){
        const response=await apiFetch('/api/boards/'+encodeURIComponent(work));
        if(!response.ok)throw new Error('This board could not be reopened. Reload to retry.');
        const data=await response.json();
        if(!data.board_data?.gameState)throw new Error('This board has no game state.');
        if(active){applyGameState(data.board_data.gameState);activateStoredBoard(data,data.board_data.gameState);}
      }
      if(!work){const raw=sessionStorage.getItem('jeopardy-login-draft');if(raw){const draft=JSON.parse(raw);if(draft.gameState?.categories){applyGameState(draft.gameState);setDraftMetadata(draft.metadata);setPendingGeneratedSave(true);}sessionStorage.removeItem('jeopardy-login-draft');}}
      if(active)setHydrating(false);
    // A board that cannot be reopened, or a broken draft, must not leave the page on its loading screen.
    })().catch(error=>{try{sessionStorage.removeItem('jeopardy-login-draft');}catch{}if(active){setSaveStatus(error.message);setHydrating(false);}});
    return()=>{active=false;};
  }, [applyGameState,activateStoredBoard]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');

    if (authMode === 'register') {
      if (authPassword !== authPasswordConfirm) {
        setAuthError('Passwords do not match');
        return;
      }
      if (
        authPassword.length < 8 ||
        !/[A-Z]/.test(authPassword) ||
        !/[0-9]/.test(authPassword)
      ) {
        setAuthError('Password must have at least 8 characters, one uppercase letter, and one number');
        return;
      }
    }

    setAuthLoading(true);
    try {
      const body = authMode === 'login'
        ? { login: authUsername, password: authPassword }
        : { username: authUsername, email: authEmail, password: authPassword };

      const res = await apiFetch(`/api/auth/${authMode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) { setAuthError(data.error || 'Error'); return; }
      setAuthUser(data);
      setShowAuth(false);
      setAuthUsername('');
      setAuthEmail('');
      setAuthPassword('');
      setAuthPasswordConfirm('');
      if (pendingGeneratedSave && !activeBoard) {
        const boardName = suggestedBoardName(draftMetadata);
        await createStoredBoard(boardName, gameState, draftMetadata);
        setPendingGeneratedSave(false);
      }
    } catch {
      setAuthError('Network error');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleLogout = async () => {
    await apiFetch('/auth/logout', { method: 'POST' });
    setAuthUser(null);
    setActiveBoard(null);
    setBoardSaveState('idle');
    setPendingGeneratedSave(false);
    setShowBoards(false);
  };

  const loadBoards = async () => {
    setBoardsLoading(true);
    try {
      let offset:number|null=0;const all:StoredBoardSummary[]=[];while(offset!==null){const res=await apiFetch('/api/boards?offset='+offset);if(!res.ok)throw new Error('Could not load boards');const data=await res.json();all.push(...data.boards);offset=data.nextOffset;}setBoards(all);
    } finally {
      setBoardsLoading(false);
    }
  };

  const openBoards = () => {
    setShowBoards(true);
    loadBoards();
  };

  const loadBoard = async (id: string) => {
    const res = await apiFetch(`/api/boards/${id}`);
    if (!res.ok) return;
    const data = (await res.json()) as StoredBoard;
    const gs = data.board_data?.gameState;
    if (gs) {
      activateStoredBoard(data, gs);
      applyGameState(freshBoardLoad(gs));
      setBoardSaveState('saved');
      setSaveStatus('Saved');
      setShowBoards(false);
    }
  };

  const deleteBoard = async (id: string) => {
    const response = await apiFetch(`/api/boards/${id}`, { method: 'DELETE', headers: {'content-type':'application/json'}, body:JSON.stringify({expectedRevision:boards.find(b=>b.id===id)?.revision}) });
    if (!response.ok) return;
    setBoards((current) => current.filter((board) => board.id !== id));
    if (activeBoardRef.current?.id === id) {
      setActiveBoard(null);
      setBoardSaveState('idle');
    }
  };

  const openSaveDialog = () => {
    setSaveBoardName(activeBoard?.name || suggestedBoardName(draftMetadata));
    setSaveStatus(null);
    setShowSaveBoard(true);
  };

  const saveBoard = async (asCopy = false) => {
    if (!saveBoardName.trim()) return;
    setSaveStatus(null);
    const board = activeBoard && !asCopy
      ? await persistActiveBoard(saveBoardName.trim(), gameState, draftMetadata)
      : await createStoredBoard(saveBoardName.trim(), gameState, draftMetadata);

    if (board) {
      setPendingGeneratedSave(false);
      setTimeout(() => {
        setShowSaveBoard(false);
        setSaveStatus(null);
      }, 700);
    }
  };

  useEffect(() => {
    if (!authUser || !activeBoard) return;
    if (boardSaveState === 'error' || boardSaveState === 'conflict') return;

    const snapshot = gameStateSnapshot(gameState);
    if (snapshot === activeBoard.savedSnapshot) return;

    const timeout = window.setTimeout(() => {
      if (saveInFlightRef.current) return;
      void persistActiveBoard(activeBoard.name, gameState, draftMetadata);
    }, 900);

    return () => window.clearTimeout(timeout);
  }, [
    activeBoard,
    authUser,
    boardSaveState,
    draftMetadata,
    gameState,
    persistActiveBoard,
  ]);

  const initialBoardSnapshot=useRef(gameStateSnapshot(gameState));
  useEffect(()=>{
    if(hydrating||!authUser||activeBoard||saveInFlightRef.current||boardSaveState==='error'||boardSaveState==='conflict')return;
    if(!pendingGeneratedSave&&gameStateSnapshot(gameState)===initialBoardSnapshot.current)return;
    const timer=window.setTimeout(()=>{void createStoredBoard(suggestedBoardName(draftMetadata),gameState,draftMetadata);},900);
    return()=>window.clearTimeout(timer);
  },[hydrating,authUser,activeBoard,boardSaveState,pendingGeneratedSave,gameState,draftMetadata,createStoredBoard]);

  const updateFinalRound=useCallback((finalRound:import('./finalRound').FinalRoundState)=>setGameState(current=>JSON.stringify(current.finalRound)===JSON.stringify(finalRound)?current:{...current,finalRound}),[]);

  const handleGeneratedBoard = ({ categories, metadata, referenceMaterials }: BoardGenerationResult) => {
    const nextState: GameState = {
      ...gameState,
      categories,
      referenceMaterials,
      finalRound: undefined,
      finalJeopardyActive: false,
    };

    setActiveBoard(null);
    setDraftMetadata(metadata);
    setBoardSaveState('idle');
    setSaveStatus(null);
    applyGameState(nextState);

    if (authUser) {
      setPendingGeneratedSave(false);
      void createStoredBoard(suggestedBoardName(metadata), nextState, metadata).then((stored) => {
        if (!stored) setPendingGeneratedSave(true);
      });
    } else {
      setPendingGeneratedSave(true);
    }
  };

  // Initialize persisted view state
  useEffect(() => {
    if (typeof window === 'undefined') return;
    
    try {
      const savedTheme = localStorage.getItem('jeopardy_theme');
      if (savedTheme) {
        setGameTheme(savedTheme);
      }
    } catch {
      // Ignore malformed saved preferences.
    }
  }, []);

  
  // Save theme preference to localStorage whenever it changes
  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('jeopardy_theme', gameTheme);
    }
  }, [gameTheme]);
  
  
  // Theme music functions have been temporarily removed

  // Handle category and question selection
  const handleQuestionSelect = (categoryIndex: number, questionIndex: number) => {
    if (gameState.players.length === 0) { buzzer.setShowSetup(true); return; }
    const question = gameState.categories[categoryIndex].questions[questionIndex];
    
    if (question.answered) return;
    
    setSelectedQuestion({ categoryIndex, questionIndex });
    setShowAnswer(false);
    setIncorrectPlayers({});
    setDailyDoubleWager(null);
    setShowDailyDoubleWager(Boolean(question.dailyDouble));
  };
  
  // Handle Daily Double wager submission
  const handleDailyDoubleWager = (wager: number) => {
    if (!selectedQuestion) return;
    
    // Validate wager
    const { categoryIndex, questionIndex } = selectedQuestion;
    const question = gameState.categories[categoryIndex].questions[questionIndex];
    const playerScore = gameState.players[gameState.currentPlayer].score;
    
    // Maximum wager is either player's score or 1000, whichever is greater
    const maxWager = Math.max(playerScore, 1000);
    
    // Ensure wager is valid
    let finalWager = wager;
    if (wager < 100) finalWager = 100; // Minimum wager is $100
    if (wager > maxWager) finalWager = maxWager; // Maximum wager
    
    // Round to nearest $100 increment
    finalWager = Math.round(finalWager / 100) * 100;
    
    // Set the wager and show the question
    setDailyDoubleWager(finalWager);
    setShowDailyDoubleWager(false);
  };

  // Toggle incorrect player selection
  const toggleIncorrectPlayer = (playerIdx: number) => {
    setIncorrectPlayers(prev => ({
      ...prev,
      [playerIdx]: !prev[playerIdx]
    }));
  };

  // Function to adjust category difficulty based on player performance
  const adjustCategoryDifficulty = (categories: Category[], categoryIndex: number): void => {
    const category = categories[categoryIndex];
    
    // Ensure difficultyAdjustments is initialized
    if (!category.difficultyAdjustments) {
      category.difficultyAdjustments = {
        200: 0,
        400: 0,
        600: 0,
        800: 0,
        1000: 0
      };
    }
    
    // Group ratings by value tier
    const valueRatings: {[key: number]: Rating[]} = {};
    
    // Collect all ratings for each value tier
    category.questions.forEach(question => {
      if (question.ratings && question.ratings.length > 0) {
        const value = question.value;
        if (!valueRatings[value]) {
          valueRatings[value] = [];
        }
        valueRatings[value] = [...valueRatings[value], ...question.ratings];
      }
    });
    
    // Calculate adjustments for each value tier
    Object.keys(valueRatings).forEach(valueStr => {
      const value = parseInt(valueStr, 10);
      const ratings = valueRatings[value];
      
      // Only adjust if we have enough data (at least 3 ratings)
      if (ratings && ratings.length >= 3) {
        const goodCount = ratings.filter(r => r.rating === 'good').length;
        const successRate = goodCount / ratings.length;
        
        // Use more gradual adjustments with a wider "normal" range
        if (successRate > 0.65) {
          // If success rate is high but not extreme, make questions slightly harder
          category.difficultyAdjustments![value] = Math.min(
            (category.difficultyAdjustments![value] || 0) + 1, 2
          );
        } else if (successRate > 0.85) {
          // If success rate is very high, make questions significantly harder
          category.difficultyAdjustments![value] = 2;
        } else if (successRate < 0.35) {
          // If success rate is low but not extreme, make questions slightly easier
          category.difficultyAdjustments![value] = Math.max(
            (category.difficultyAdjustments![value] || 0) - 1, -2
          );
        } else if (successRate < 0.15) {
          // If success rate is very low, make questions significantly easier
          category.difficultyAdjustments![value] = -2;
        }
        // For success rates between 35-65%, maintain current difficulty
      }
    });
    
    // Save adjustments to localStorage for persistence
    try {
      const adjustmentsKey = 'jeopardy_difficulty_adjustments';
      const savedAdjustments = localStorage.getItem(adjustmentsKey);
      const allAdjustments = savedAdjustments ? JSON.parse(savedAdjustments) : {};
      
      // Update with the latest adjustments
      allAdjustments[category.title] = category.difficultyAdjustments;
      localStorage.setItem(adjustmentsKey, JSON.stringify(allAdjustments));
      
      // Also save ratings for analytics
      const ratingsKey = 'jeopardy_question_difficulty_ratings';
      const allRatings = localStorage.getItem(ratingsKey) ? 
        JSON.parse(localStorage.getItem(ratingsKey) || '[]') : [];
      
      // Add new ratings to the stored collection
      category.questions.forEach(question => {
        if (question.ratings && question.ratings.length > 0) {
          question.ratings.forEach(rating => {
            allRatings.push({
              category: category.title,
              value: question.value,
              clue: question.text,
              answer: question.answer,
              rating: rating.rating,
              timestamp: rating.timestamp
            });
          });
        }
      });
      
      localStorage.setItem(ratingsKey, JSON.stringify(allRatings));
    } catch (e) {
      console.error('Error saving difficulty adjustments:', e);
    }
  };

  // Handle answering questions
  const handleAnswer = (correct: boolean, playerIndex?: number) => {
    if (!selectedQuestion) return;
    
    
    const { categoryIndex, questionIndex } = selectedQuestion;
    let questionValue = gameState.categories[categoryIndex].questions[questionIndex].value;
    
    // If this is a Daily Double, use the wager instead of the standard value
    if (gameState.categories[categoryIndex].questions[questionIndex].dailyDouble && dailyDoubleWager !== null) {
      questionValue = dailyDoubleWager;
    }
    
    // Update player score - use provided playerIndex or current player if not specified
    const updatedPlayers = [...gameState.players];
    const scorePlayerIndex = playerIndex !== undefined ? playerIndex : gameState.currentPlayer;
    
    updatedPlayers[scorePlayerIndex].score += correct 
      ? questionValue 
      : -questionValue;
    
    // Mark question as answered and add rating
    const updatedCategories = [...gameState.categories];
    
    // Add rating to the question
    const rating: Rating = {
      rating: correct ? 'good' : 'bad',
      timestamp: new Date().toISOString()
    };
    
    // Ensure ratings array exists
    if (!updatedCategories[categoryIndex].questions[questionIndex].ratings) {
      updatedCategories[categoryIndex].questions[questionIndex].ratings = [];
    }
    
    // Add the new rating
    updatedCategories[categoryIndex].questions[questionIndex].ratings!.push(rating);
    updatedCategories[categoryIndex].questions[questionIndex].answered = true;
    updatedCategories[categoryIndex].questions[questionIndex].revealed = true;
    
    // Update difficulty adjustments based on this answer
    adjustCategoryDifficulty(updatedCategories, categoryIndex);
    
    // If player who answered was correct, make them the current player, 
    // otherwise move to the next player
    let nextPlayerIndex;
    if (correct && playerIndex !== undefined) {
      nextPlayerIndex = playerIndex; // If correct, the player who answered gets control
    } else {
      nextPlayerIndex = (gameState.currentPlayer + 1) % gameState.players.length;
    }
    
    setGameState({
      ...gameState,
      categories: updatedCategories,
      players: updatedPlayers,
      currentPlayer: nextPlayerIndex
    });
    
    resetClueView();
  };
  
  // Handle deducting points from multiple players
  const handleMultipleIncorrect = () => {
    if (!selectedQuestion) return;
    
    const { categoryIndex, questionIndex } = selectedQuestion;
    let questionValue = gameState.categories[categoryIndex].questions[questionIndex].value;
    
    // If this is a Daily Double, use the wager instead of the standard value
    if (gameState.categories[categoryIndex].questions[questionIndex].dailyDouble && dailyDoubleWager !== null) {
      questionValue = dailyDoubleWager;
    }
    
    
    // Update player scores for all selected incorrect players
    const updatedPlayers = [...gameState.players];
    
    Object.keys(incorrectPlayers).forEach(playerIdxStr => {
      const playerIdx = parseInt(playerIdxStr, 10);
      if (incorrectPlayers[playerIdx]) {
        updatedPlayers[playerIdx].score -= questionValue;
      }
    });
    
    // Mark question as answered and add rating
    const updatedCategories = [...gameState.categories];
    
    // Add "bad" rating to the question if at least one player got it wrong
    if (Object.keys(incorrectPlayers).length > 0) {
      const rating: Rating = {
        rating: 'bad',
        timestamp: new Date().toISOString()
      };
      
      // Ensure ratings array exists
      if (!updatedCategories[categoryIndex].questions[questionIndex].ratings) {
        updatedCategories[categoryIndex].questions[questionIndex].ratings = [];
      }
      
      // Add the new rating
      updatedCategories[categoryIndex].questions[questionIndex].ratings!.push(rating);
    }
    
    updatedCategories[categoryIndex].questions[questionIndex].answered = true;
    updatedCategories[categoryIndex].questions[questionIndex].revealed = true;
    
    // Update difficulty adjustments based on this answer
    adjustCategoryDifficulty(updatedCategories, categoryIndex);
    
    // Move to the next player
    const nextPlayerIndex = (gameState.currentPlayer + 1) % gameState.players.length;
    
    setGameState({
      ...gameState,
      categories: updatedCategories,
      players: updatedPlayers,
      currentPlayer: nextPlayerIndex
    });
    
    resetClueView();
  };
  
  // Handle editing a category title
  const handleEditCategory = (index: number) => {
    if (!showEditor) return;
    setEditingCategory({
      index,
      title: gameState.categories[index].title
    });
  };
  
  // Save edited category title
  const saveCategory = () => {
    if (!editingCategory) return;
    
    const updatedCategories = [...gameState.categories];
    updatedCategories[editingCategory.index].title = editingCategory.title;
    
    setGameState({
      ...gameState,
      categories: updatedCategories
    });
    
    setEditingCategory(null);
  };
  
  // Handle editing a question
  const handleEditQuestion = (categoryIndex: number, questionIndex: number) => {
    if (!showEditor) return;
    
    const question = gameState.categories[categoryIndex].questions[questionIndex];
    setEditingQuestion({
      categoryIndex,
      questionIndex,
      text: question.text,
      answer: question.answer,
      value: question.value,
      dailyDouble: question.dailyDouble
    });
  };
  
  // Stable callbacks for memoized QuestionCell — skip re-renders during auth/UI state changes
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const handleQuestionSelectCb = useCallback(handleQuestionSelect, [gameState]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const handleEditQuestionCb = useCallback(handleEditQuestion, [gameState, showEditor]);

  // Save edited question
  const saveQuestion = () => {
    if (!editingQuestion) return;
    
    const { categoryIndex, questionIndex, text, answer, value, dailyDouble } = editingQuestion;
    const categoryTitle = gameState.categories[categoryIndex].title;
    
    // Validate that the question follows both word exclusion rule and specificity requirement
    const validation = validateQuestionRule(categoryTitle, text, answer);
    
    // If validation fails, show warning and ask for confirmation
    if (!validation.valid) {
      // Log format issue for data collection
      logBadResponse(categoryTitle, text, answer, validation.reason || "Format issue");
      
      // For vague questions, show a warning dialog to the user
      if (validation.reason?.includes("too vague")) {
        const confirmSave = window.confirm(
          `Warning: This clue may be problematic.\n\n${validation.reason}\n\nFor example, a clue like "This East Asian country is known for its unique blend of traditional and modern culture" could accept multiple answers like Japan, South Korea, China, etc.\n\nDo you want to save anyway?`
        );
        
        if (!confirmSave) {
          return; // Don't save if the user cancels
        }
      }
    }
    
    const updatedCategories = [...gameState.categories];
    updatedCategories[categoryIndex].questions[questionIndex] = {
      ...updatedCategories[categoryIndex].questions[questionIndex],
      text,
      answer,
      value,
      dailyDouble,
      ruleViolation: validation.valid ? null : validation.reason
    };
    
    setGameState({
      ...gameState,
      categories: updatedCategories
    });
    
    setEditingQuestion(null);
  };

  // Check if all questions have been answered
  const allQuestionsAnswered = (): boolean => {
    return gameState.categories.every(category => 
      category.questions.every(question => question.answered)
    );
  };

  // Toggle answer visibility
  const toggleShowAnswer = () => {
    setShowAnswer(!showAnswer);
  };
  
  // Reset the game
  const resetGame = () => {
    if (window.confirm("Are you sure you want to reset the game? All progress will be lost.")) {
      const resetState: GameState = {
        categories: initializeCategories(),
        players: initializePlayers(playerCount),
        currentPlayer: 0,
        finalJeopardyActive: false
      };
      setActiveBoard(null);
      setDraftMetadata(DEFAULT_BOARD_METADATA);
      setPendingGeneratedSave(false);
      setBoardSaveState('idle');
      applyGameState(resetState);
    }
  };
  
  
  // Export game board to JSON file
  const exportGameBoard = () => {
    try {
      const exportData = {
        name: `Jeopardy Board Export - ${new Date().toLocaleString()}`,
        date: new Date().toISOString(),
        gameState: gameState,
        version: "1.0"
      };
      
      const dataStr = JSON.stringify(exportData, null, 2);
      
      // Check if data is too large (>10MB)
      if (dataStr.length > 10 * 1024 * 1024) {
        alert('Game board is too large to export. Please reduce the number of categories or questions.');
        return;
      }
      
      const dataBlob = new Blob([dataStr], { type: 'application/json' });
      
      // Use modern download approach
      if (navigator.userAgent.includes('Safari') && !navigator.userAgent.includes('Chrome')) {
        // Safari fallback
        const newWindow = window.open();
        if (newWindow) {
          newWindow.document.write(`<pre>${dataStr}</pre>`);
          newWindow.document.title = 'Jeopardy Board Export - Copy and Save as .json file';
        }
      } else {
        const url = URL.createObjectURL(dataBlob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `jeopardy-board-${Date.now()}.json`;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        
        // Clean up immediately
        setTimeout(() => {
          document.body.removeChild(link);
          URL.revokeObjectURL(url);
        }, 100);
      }
      
      console.log('Game board exported successfully');
    } catch (error) {
      console.error('Export error:', error);
      alert('Failed to export game board. Please try again.');
    }
  };
  
  // Import game board from JSON file
  const importGameBoard = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    
    // Check file size (max 10MB)
    if (file.size > 10 * 1024 * 1024) {
      alert('File is too large. Please select a file smaller than 10MB.');
      event.target.value = '';
      return;
    }
    
    // Check file type
    if (!file.name.toLowerCase().endsWith('.json')) {
      alert('Please select a valid JSON file.');
      event.target.value = '';
      return;
    }
    
    const reader = new FileReader();
    
    reader.onerror = () => {
      alert('Error reading file. Please try again.');
      event.target.value = '';
    };
    
    reader.onload = (e) => {
      try {
        const content = e.target?.result as string;
        
        if (!content || content.trim() === '') {
          throw new Error('File is empty');
        }
        
        const parsed = JSON.parse(content);
        const importedData = parsed.content?.record?.board_data || parsed.board_data || parsed;
        
        // Validate the imported data structure
        if (!importedData || typeof importedData !== 'object') {
          throw new Error('Invalid file format - not a valid JSON object');
        }
        
        if (!importedData.gameState || !importedData.gameState.categories || !importedData.gameState.players) {
          throw new Error('Invalid file format - missing required game data');
        }
        
        // Additional validation
        if (!Array.isArray(importedData.gameState.categories) || !Array.isArray(importedData.gameState.players)) {
          throw new Error('Invalid file format - categories and players must be arrays');
        }
        
        if (importedData.gameState.categories.length !== 6) {
          throw new Error('Invalid file format - must have exactly 6 categories');
        }
        
        const confirmMessage = `Import "${importedData.name || 'Unnamed Board'}"?\n\nThis will replace your current game board and all progress will be lost.`;
        
        if (window.confirm(confirmMessage)) {
          setActiveBoard(null);
          setDraftMetadata({ schemaVersion: 1, source: 'imported' });
          setPendingGeneratedSave(false);
          setBoardSaveState('idle');
          history.replaceState(null, '', '/');
          applyGameState(freshBoardLoad(importedData.gameState as GameState));
          console.log('Game board imported successfully');
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        alert(`Error importing file: ${errorMessage}`);
        console.error('Import error:', error);
      } finally {
        // Always clear the input
        event.target.value = '';
      }
    };
    
    reader.readAsText(file);
  };
  
  // Open player settings
  const openPlayerSettings = () => {
    setEditingPlayers([...gameState.players]); // Copy current players for editing
    setTempPlayerCount(gameState.players.length);
    setShowPlayerSettings(true);
  };
  
  // Save player settings
  const savePlayerSettings = () => {
    // Create new player array with updated count
    let updatedPlayers: Player[];
    
    if (tempPlayerCount === editingPlayers.length) {
      // Just update names of existing players
      updatedPlayers = [...editingPlayers];
    } else if (tempPlayerCount > editingPlayers.length) {
      // Add new players
      updatedPlayers = [...editingPlayers];
      for (let i = editingPlayers.length + 1; i <= tempPlayerCount; i++) {
        updatedPlayers.push({
          name: `Contestant ${i}`,
          score: 0,
          active: false
        });
      }
    } else {
      // Remove players (keep only the first tempPlayerCount players)
      updatedPlayers = editingPlayers.slice(0, tempPlayerCount);
    }
    
    // Update game state with new players
    setGameState({
      ...gameState,
      players: updatedPlayers,
      // If current player is now out of bounds, reset to player 0
      currentPlayer: gameState.currentPlayer >= tempPlayerCount ? 0 : gameState.currentPlayer
    });
    
    // Update the player count
    setPlayerCount(tempPlayerCount);
    
    // Close the modal
    setShowPlayerSettings(false);
  };
  
  // Toggle Final Jeopardy mode
  const activateFinalJeopardy = () => {
    if (!gameState.finalRound && !allQuestionsAnswered()) {
      if (!window.confirm("Not all questions have been answered. Are you sure you want to proceed to Final Jeopardy?")) {
        return;
      }
    }
    
    setGameState({
      ...gameState,
      finalJeopardyActive: true
    });
  };
  
  // Full game render
  if (hydrating) {
    return (
      <>
        <ArcadeHeader authenticated={Boolean(authUser)} />
        <p role="status">{saveStatus || 'Opening game…'}</p>
      </>
    );
  }

  return (
    <>
      <ArcadeHeader
        authenticated={Boolean(authUser)}
        onHome={async event => {
          event.preventDefault();
          const href = event.currentTarget.href;
          if (authUser && activeBoard && gameStateSnapshot(gameState) !== activeBoard.savedSnapshot
            && !await persistActiveBoard(activeBoard.name, gameState, draftMetadata)) return;
          location.assign(href);
        }}
        onAccount={async event => {
          event.preventDefault();
          const href = event.currentTarget.href;
          if (authUser) {
            if (activeBoard && gameStateSnapshot(gameState) !== activeBoard.savedSnapshot
              && !await persistActiveBoard(activeBoard.name, gameState, draftMetadata)) return;
          } else {
            sessionStorage.setItem('jeopardy-login-draft', JSON.stringify({ gameState, metadata: draftMetadata }));
          }
          location.assign(href);
        }}
      />
      <div className={`jeopardy-game ${gameTheme}`}>
      {/* Game Board */}
      <div className="game-board">
        <header className="game-header">
        <h1 className="game-title">Jeopardy!</h1>

        <div className="game-controls" role="group" aria-label="Game controls">
          <button className="btn-primary" onClick={() => setShowSettings(true)}>New board</button>
          <details className="control-menu" onToggle={closeOtherMenus} onKeyDown={event => {
            if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); }
          }}>
            <summary>Board <span aria-hidden="true">⌄</span></summary>
            <div className="control-menu-panel" onClick={event => {
              if ((event.target as HTMLElement).closest('button, a')) event.currentTarget.closest('details')?.removeAttribute('open');
            }}>
              <h2>Your board</h2>
              <button onClick={() => setShowEditor(!showEditor)} disabled={Boolean(buzzer.code)}>{showEditor ? 'Close editor' : 'Edit clues'}</button>
              {authUser && <>
                <button onClick={openBoards}>My boards</button>
                <button onClick={openSaveDialog}>{activeBoard ? 'Save / rename' : 'Save board'}</button>
              </>}
              <h2>Import and export</h2>
              <button onClick={() => importFileRef.current?.click()}>Import board file</button>
              <button onClick={exportGameBoard}>Export board file</button>
              {authUser && <a href="/import">Import previous boards</a>}
            </div>
          </details>
          <details className="control-menu" onToggle={closeOtherMenus} onKeyDown={event => {
            if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); }
          }}>
            <summary>Game <span aria-hidden="true">⌄</span></summary>
            <div className="control-menu-panel" onClick={event => {
              if ((event.target as HTMLElement).closest('button')) event.currentTarget.closest('details')?.removeAttribute('open');
            }}>
              <h2>Game setup</h2>
              <button onClick={openPlayerSettings} disabled={Boolean(buzzer.code)}>Contestants ({gameState.players.length})</button>
              <button onClick={() => buzzer.setShowSetup(true)}>Remote buzzers{buzzer.code ? ` · ${buzzer.code}` : ''}</button>
              <label className="control-menu-label" htmlFor="game-theme">Theme</label>
              <select id="game-theme" value={gameTheme} onChange={event => setGameTheme(event.target.value)}>
                <option value="standard">Standard</option><option value="dark">Dark</option><option value="retro">Retro</option>
              </select>
              <h2>Game progress</h2>
              <button onClick={activateFinalJeopardy} disabled={gameState.finalJeopardyActive || gameState.players.length === 0}>Final Jeopardy</button>
              <button className="btn-danger" onClick={resetGame} disabled={Boolean(buzzer.code)}>Reset game</button>
            </div>
          </details>
          <input ref={importFileRef} type="file" accept=".json" onChange={importGameBoard} style={{ display: 'none' }} />
          {activeBoard && <span role="status" className={`cloud-save-state cloud-save-state--${boardSaveState}`}>
            {boardSaveState === 'saving' && 'Saving…'}{boardSaveState === 'saved' && 'Saved'}
            {boardSaveState === 'error' && 'Save failed'}{boardSaveState === 'conflict' && 'Reload needed'}
          </span>}
        </div>
        </header>
        <BuzzerSetup host={buzzer} />

        {/* AI Settings Modal */}
        {showSettings && (
          <AISettingsModal
            signedIn={Boolean(authUser)}
            initialReferences={gameState.referenceMaterials}
            onClose={() => setShowSettings(false)}
            onGeneratedCategories={handleGeneratedBoard}
          />
        )}
        
        {/* Final Jeopardy UI */}
        {gameState.finalJeopardyActive ? (
          <FinalJeopardy
            saved={gameState.finalRound}
            onStateChange={updateFinalRound}
            players={gameState.players}
            categories={gameState.categories}
            referenceMaterials={gameState.referenceMaterials}
            onComplete={(finalRound) =>
              setGameState((currentState) => ({ ...currentState,
                players: currentState.finalRound?.applied ? currentState.players : finalRound.finalPlayers,
                finalRound, finalJeopardyActive: false }))
            }
            onCancel={() => setGameState((currentState) => ({ ...currentState, finalJeopardyActive: false }))}
          />
        ) : (
          <div className="board-scroll" role="region" aria-label="Game board, six categories">
          <div className="board-grid">
            {/* Categories Header */}
            <div className="categories-row">
              {gameState.categories.map((category, categoryIndex) => (
                <div 
                  key={categoryIndex} 
                  className={`category-header ${showEditor ? 'editable' : ''}`}
                  role={showEditor ? 'button' : 'heading'}
                  aria-level={showEditor ? undefined : 2}
                  tabIndex={showEditor ? 0 : undefined}
                  onKeyDown={event => { if (showEditor && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); handleEditCategory(categoryIndex); } }}
                  onClick={() => handleEditCategory(categoryIndex)}
                >
                  <CategoryTitle title={category.title} />
                  {showEditor && (
                    <div className="edit-icon">✏️</div>
                  )}
                </div>
              ))}
            </div>
            
            {/* Questions Grid */}
            {[0, 1, 2, 3, 4].map(questionIndex => (
              <div key={questionIndex} className="questions-row">
                {gameState.categories.map((category, categoryIndex) => (
                  <QuestionCell
                    key={`${categoryIndex}-${questionIndex}`}
                    question={category.questions[questionIndex]}
                    category={category}
                    categoryIndex={categoryIndex}
                    questionIndex={questionIndex}
                    showEditor={showEditor}
                    onSelect={handleQuestionSelectCb}
                    onEdit={handleEditQuestionCb}
                  />
                ))}
              </div>
            ))}
          </div>
          </div>
        )}
        
        {/* Selected Question View */}
        {selectedQuestion && (
          <>
          <div className="clue-backdrop" aria-hidden="true" onPointerDown={onOutsidePress} onClick={onOutsideClick} />
          <div className="question-view" onPointerDown={onOutsidePress} onClick={onOutsideClick}>
            <div className="question-content" ref={cluePanelRef} tabIndex={-1} role="dialog" aria-label={`${gameState.categories[selectedQuestion.categoryIndex].title} for $${gameState.categories[selectedQuestion.categoryIndex].questions[selectedQuestion.questionIndex].value}`}>
              {clueCloseError && <p role="alert">{clueCloseError}</p>}
              <p className="question-category">{gameState.categories[selectedQuestion.categoryIndex].title}</p>
              {/* Daily Double Wager Screen */}
              {gameState.categories[selectedQuestion.categoryIndex].questions[selectedQuestion.questionIndex].dailyDouble && showDailyDoubleWager ? (
                <div className="daily-double-reveal">
                  <h2>Daily Double!</h2>
                  <div className="daily-double-animation"></div>
                  
                  <div className="daily-double-wager">
                    <p className="wager-instructions">
                      {gameState.players[gameState.currentPlayer].name}, enter your wager:
                    </p>
                    
                    <div className="wager-info">
                      <p>Current score: ${gameState.players[gameState.currentPlayer].score}</p>
                      <p>Maximum wager: ${Math.max(gameState.players[gameState.currentPlayer].score, 1000)}</p>
                      <p className="wager-note">Wagers must be in $100 increments</p>
                    </div>
                    
                    <div className="wager-input-container">
                      <input 
                        type="number" 
                        className="wager-input"
                        placeholder="Enter wager"
                        min={100}
                        max={Math.max(gameState.players[gameState.currentPlayer].score, 1000)}
                        step={100}
                        onChange={(e) => {
                          const value = parseInt(e.target.value) || 0;
                          // Round to nearest $100
                          const roundedValue = Math.round(value / 100) * 100;
                          setDailyDoubleWager(roundedValue);
                        }}
                      />
                      <button 
                        className="wager-button"
                        onClick={() => handleDailyDoubleWager(dailyDoubleWager || gameState.categories[selectedQuestion.categoryIndex].questions[selectedQuestion.questionIndex].value)}
                      >
                        Confirm Wager
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  {/* Daily Double Question Display (after wager is made) */}
                  {gameState.categories[selectedQuestion.categoryIndex].questions[selectedQuestion.questionIndex].dailyDouble && !showDailyDoubleWager ? (
                    <div className="daily-double-question">
                      <div className="daily-double-header">
                        <h2>Daily Double</h2>
                        <p className="wager-display">Wager: ${dailyDoubleWager}</p>
                      </div>
                      <p className="question-text">
                        {gameState.categories[selectedQuestion.categoryIndex].questions[selectedQuestion.questionIndex].text}
                      </p>
                    </div>
                  ) : (
                    // Regular Question Display
                    <>
                      <h2>${gameState.categories[selectedQuestion.categoryIndex].questions[selectedQuestion.questionIndex].value}</h2>
                      <p className="question-text">
                        {gameState.categories[selectedQuestion.categoryIndex].questions[selectedQuestion.questionIndex].text}
                      </p>
                    </>
                  )}
                  
                  {/* Answer Display (for both regular and daily double) */}
                  {showAnswer && (
                    <div className="answer">
                      <h3>Correct Response:</h3>
                      <p className="correct-response">{gameState.categories[selectedQuestion.categoryIndex].questions[selectedQuestion.questionIndex].answer}</p>
                    </div>
                  )}
                  
                  <div className="question-controls">
                    <div className="button-row">
                      <button className={showAnswer ? 'btn-ghost' : 'btn-primary'} onClick={async () => {
                        if (!showAnswer && buzzer.code && !buzzer.dailyDouble && buzzer.round?.state !== 'resolved') {
                          if (!await buzzer.lock(true)) return;
                        }
                        toggleShowAnswer();
                      }}>
                        {showAnswer ? 'Hide Response' : 'Reveal Response'}
                      </button>
                      
                      {showAnswer && (
                        <button 
                          className="back-button"
                          onClick={() => {
                            // Mark the question as answered even with no points
                            if (selectedQuestion) {
                              const { categoryIndex, questionIndex } = selectedQuestion;
                              const updatedCategories = [...gameState.categories];
                              updatedCategories[categoryIndex].questions[questionIndex].answered = true;
                              updatedCategories[categoryIndex].questions[questionIndex].revealed = true;
                              
                              setGameState({
                                ...gameState,
                                categories: updatedCategories
                              });
                            }
                            
                            void dismissClue();
                          }}
                        >
                          Return to Board (No Points)
                        </button>
                      )}
                    </div>
                    
                    {showAnswer && (!buzzer.code || buzzer.dailyDouble) ? (
                      <div className="player-selection">
                        <h4>Award Points To:</h4>
                        <div className="player-answer-buttons">
                          {gameState.players.map((player, idx) => (
                            <div key={idx} className="player-answer-option">
                              <div className="player-name">{player.name}</div>
                              <div className="answer-buttons">
                                <button 
                                  className="correct-button" 
                                  onClick={() => handleAnswer(true, idx)}
                                >
                                  Correct
                                </button>
                                <button 
                                  className="incorrect-button" 
                                  onClick={() => handleAnswer(false, idx)}
                                >
                                  Incorrect
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                        
                        <div className="multi-deduction">
                          <h4>Deduct From Multiple Contestants</h4>
                          <div className="player-checkboxes">
                            {gameState.players.map((player, idx) => (
                              <div 
                                key={idx} 
                                className="player-checkbox"
                                onClick={() => toggleIncorrectPlayer(idx)}
                              >
                                <input
                                  type="checkbox"
                                  id={`incorrect-${idx}`}
                                  checked={!!incorrectPlayers[idx]}
                                  onChange={() => {}} // Handler moved to parent div for better UX
                                />
                                <label htmlFor={`incorrect-${idx}`}>{player.name}</label>
                              </div>
                            ))}
                          </div>
                          <button
                            className="deduct-multiple-button"
                            onClick={handleMultipleIncorrect}
                            disabled={Object.keys(incorrectPlayers).length === 0}
                          >
                            {Object.keys(incorrectPlayers).length > 0 
                              ? `Deduct Points from ${Object.keys(incorrectPlayers).length} Player${Object.keys(incorrectPlayers).length > 1 ? 's' : ''}`
                              : 'Select Players to Deduct Points'}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                </>
              )}
            </div>
          </div>
          </>
        )}
      </div>
      
      <BuzzerDock hidden={Boolean(showSettings || showAuth || showBoards || showSaveBoard || showPlayerSettings || editingCategory || editingQuestion)} host={buzzer} clueOpen={Boolean(selectedQuestion)} onFinish={() => { void dismissClue(); }} />
      {/* Scoreboard */}
      <div className="scoreboard">
        {gameState.players.map((player, index) => (
          <div 
            key={index} 
            className={`player ${index === gameState.currentPlayer ? 'active' : ''}`}
            aria-current={index === gameState.currentPlayer ? 'true' : undefined}
          >
            <p className="player-name">{player.name}</p>
            {index === gameState.currentPlayer && <span className="sr-only">Controls the board</span>}
            <p className="score">${player.score}</p>
          </div>
        ))}
      </div>
      
      {/* Category Editor Modal */}
      {editingCategory && (
        <div className="editor-modal">
          <div className="editor-content">
            <h2>Edit Category</h2>
            <div className="form-group">
              <label>Category Title:</label>
              <input 
                type="text" 
                value={editingCategory.title} 
                onChange={(e) => setEditingCategory({...editingCategory, title: e.target.value})}
                autoFocus
              />
            </div>
            <div className="button-group">
              <button className="btn-ghost" onClick={() => setEditingCategory(null)}>Cancel</button>
              <button className="btn-primary" onClick={saveCategory}>Save</button>
            </div>
          </div>
        </div>
      )}
      
      {/* Question Editor Modal */}
      {editingQuestion && (
        <div className="editor-modal">
          <div className="editor-content">
            <h2>Edit Clue</h2>
            
            {/* Live validation logic runs silently */}
            
            <div className="form-group">
              <label>Clue Text:</label>
              <textarea 
                value={editingQuestion.text} 
                onChange={(e) => setEditingQuestion({...editingQuestion, text: e.target.value})}
                rows={4}
                autoFocus
                placeholder="Enter the clue text here"
              />
            </div>
            <div className="form-group">
              <label>Correct Response:</label>
              <input 
                type="text" 
                value={editingQuestion.answer} 
                onChange={(e) => setEditingQuestion({...editingQuestion, answer: e.target.value})}
                placeholder="Enter the correct response"
              />
            </div>
            <div className="form-group">
              <label>Value:</label>
              <select 
                value={editingQuestion.value}
                onChange={(e) => setEditingQuestion({...editingQuestion, value: parseInt(e.target.value, 10)})}
              >
                <option value="200">$200</option>
                <option value="400">$400</option>
                <option value="600">$600</option>
                <option value="800">$800</option>
                <option value="1000">$1000</option>
              </select>
            </div>
            <div className="form-group">
              <div className="daily-double-toggle">
                <input
                  type="checkbox"
                  id="dailyDoubleToggle"
                  checked={editingQuestion.dailyDouble === true}
                  onChange={(e) => setEditingQuestion({...editingQuestion, dailyDouble: e.target.checked})}
                />
                <label htmlFor="dailyDoubleToggle">Mark as Daily Double</label>
              </div>
            </div>
            <div className="button-group">
              <button className="btn-ghost" onClick={() => setEditingQuestion(null)}>Cancel</button>
              <button className="btn-primary" onClick={saveQuestion}>Save</button>
            </div>
          </div>
        </div>
      )}
      
      {/* Auth Modal */}
      {showAuth && (
        <div className="cloud-modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setShowAuth(false); }}>
          <div className="cloud-modal">
            <button className="cloud-modal-close" onClick={() => setShowAuth(false)}>&#x2715;</button>
            <h2 className="cloud-modal-title">{authMode === 'login' ? 'Sign In' : 'Create Account'}</h2>
            <div className="cloud-modal-tabs">
              <button className={`cloud-modal-tab${authMode === 'login' ? ' active' : ''}`} onClick={() => { setAuthMode('login'); setAuthError(''); setAuthEmail(''); setAuthPasswordConfirm(''); }}>Sign In</button>
              <button className={`cloud-modal-tab${authMode === 'register' ? ' active' : ''}`} onClick={() => { setAuthMode('register'); setAuthError(''); }}>Register</button>
            </div>
            <form onSubmit={handleAuthSubmit} className="cloud-modal-form">
              <input
                className="cloud-modal-input"
                type="text"
                placeholder={authMode === 'login' ? 'Username or email' : 'Username'}
                value={authUsername}
                onChange={(e) => setAuthUsername(e.target.value)}
                autoComplete="username"
                required
              />

              {authMode === 'register' && (
                <input
                  className="cloud-modal-input"
                  type="email"
                  placeholder="Email address"
                  value={authEmail}
                  onChange={(e) => setAuthEmail(e.target.value)}
                  autoComplete="email"
                  required
                />
              )}

              <div className="cloud-pw-wrap">
                <input
                  className="cloud-modal-input"
                  type="password"
                  placeholder="Password"
                  value={authPassword}
                  onChange={(e) => setAuthPassword(e.target.value)}
                  autoComplete={authMode === 'login' ? 'current-password' : 'new-password'}
                  required
                />
                {authMode === 'register' && authPassword.length > 0 && (() => {
                  const s = getPasswordStrength(authPassword);
                  return (
                    <div className="pw-strength">
                      <div className="pw-strength-bar">
                        {[1,2,3,4,5].map(i => (
                          <div
                            key={i}
                            className="pw-strength-seg"
                            style={{ background: i <= s.score ? s.color : '#1a3a6a' }}
                          />
                        ))}
                      </div>
                      <span className="pw-strength-label" style={{ color: s.color }}>{s.label}</span>
                    </div>
                  );
                })()}
              </div>

              {authMode === 'register' && (
                <>
                  <input
                    className="cloud-modal-input"
                    type="password"
                    placeholder="Confirm password"
                    value={authPasswordConfirm}
                    onChange={(e) => setAuthPasswordConfirm(e.target.value)}
                    autoComplete="new-password"
                    required
                  />
                  <ul className="pw-requirements">
                    <li className={authPassword.length >= 8 ? 'met' : ''}>At least 8 characters</li>
                    <li className={/[A-Z]/.test(authPassword) ? 'met' : ''}>One uppercase letter</li>
                    <li className={/[0-9]/.test(authPassword) ? 'met' : ''}>One number</li>
                    <li className={authPassword === authPasswordConfirm && authPasswordConfirm.length > 0 ? 'met' : ''}>Passwords match</li>
                  </ul>
                </>
              )}

              {authError && <p className="cloud-modal-error">{authError}</p>}
              <button className="cloud-modal-submit" type="submit" disabled={authLoading}>
                {authLoading ? 'Please wait…' : authMode === 'login' ? 'Sign In' : 'Create Account'}
              </button>
            </form>
            <p className="cloud-modal-note">Your boards are saved to the server and accessible from any device.</p>
          </div>
        </div>
      )}

      {/* My Boards Modal */}
      {showBoards && (
        <div className="cloud-modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setShowBoards(false); }}>
          <div className="cloud-modal cloud-modal--wide">
            <button className="cloud-modal-close" onClick={() => setShowBoards(false)}>&#x2715;</button>
            <h2 className="cloud-modal-title">My Boards</h2>
            {boardsLoading ? (
              <p className="cloud-modal-note">Loading…</p>
            ) : boards.length === 0 ? (
              <p className="cloud-modal-note">No saved boards yet. Save the current board to add it here.</p>
            ) : (
              <ul className="boards-list">
                {boards.map(b => (
                  <li key={b.id} className={`boards-list-item${activeBoard?.id === b.id ? ' boards-list-item--active' : ''}`}>
                    <div className="boards-item-info">
                      <span className="boards-item-name">{b.name}</span>
                      <span className="boards-item-meta">
                        {b.source === 'generated' ? 'Generated' : b.source === 'imported' ? 'Imported' : 'Manual'}
                        {b.ai_model ? ` · ${b.ai_model}` : ''}
                      </span>
                      <span className="boards-item-date">
                        Updated {new Date(b.updated_at).toLocaleString()}
                        {` · revision ${b.revision}`}
                      </span>
                    </div>
                    <div className="boards-item-actions">
                      <button className="boards-btn boards-btn-load" onClick={() => loadBoard(b.id)}>
                        {activeBoard?.id === b.id ? 'Reload' : 'Load'}
                      </button>
                      <button className="boards-btn boards-btn-delete" onClick={() => deleteBoard(b.id)}>Delete</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Save Board Dialog */}
      {showSaveBoard && (
        <div className="cloud-modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setShowSaveBoard(false); }}>
          <div className="cloud-modal">
            <button className="cloud-modal-close" onClick={() => setShowSaveBoard(false)}>&#x2715;</button>
            <h2 className="cloud-modal-title">{activeBoard ? 'Save Board' : 'Save New Board'}</h2>
            <div className="cloud-modal-form">
              <input
                className="cloud-modal-input"
                type="text"
                placeholder="Board name…"
                value={saveBoardName}
                onChange={(e) => setSaveBoardName(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void saveBoard(false)}
                autoFocus
              />
              {activeBoard && (
                <p className="cloud-modal-note">
                  Changes to this board save automatically. Rename it here or save a separate copy.
                </p>
              )}
              {saveStatus && <p className={`cloud-modal-note${saveStatus === 'Saved' ? ' cloud-modal-note--success' : ' cloud-modal-error'}`}>{saveStatus}</p>}
              <button className="cloud-modal-submit" onClick={() => void saveBoard(false)} disabled={!saveBoardName.trim() || boardSaveState === 'saving'}>
                {activeBoard ? 'Save changes' : 'Save board'}
              </button>
              {activeBoard && (
                <button className="cloud-modal-secondary" onClick={() => void saveBoard(true)} disabled={!saveBoardName.trim() || boardSaveState === 'saving'}>
                  Save as copy
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Contestants Modal */}
      {showPlayerSettings && (
        <div className="editor-modal">
          <div className="editor-content">
            <h2>Contestants</h2>
            <div className="form-group">
              <label>Number of contestants:</label>
              <select 
                value={tempPlayerCount} 
                onChange={(e) => {
                  const newCount = parseInt(e.target.value, 10);
                  setTempPlayerCount(newCount);
                  
                  // Adjust editing players array based on new count
                  if (newCount > editingPlayers.length) {
                    // Add new players
                    const newPlayers = [...editingPlayers];
                    for (let i = editingPlayers.length + 1; i <= newCount; i++) {
                      newPlayers.push({
                        name: `Contestant ${i}`,
                        score: 0,
                        active: false
                      });
                    }
                    setEditingPlayers(newPlayers);
                  } else if (newCount < editingPlayers.length) {
                    // Remove excess players
                    setEditingPlayers(editingPlayers.slice(0, newCount));
                  }
                }}
              >
                <option value="2">2 Contestants</option>
                <option value="3">3 Contestants</option>
                <option value="4">4 Contestants</option>
              </select>
            </div>
            
            {/* Player name editor */}
            {editingPlayers.map((player, index) => (
              <div className="form-group" key={index}>
                <label>Contestant {index + 1} name:</label>
                <input 
                  type="text" 
                  value={player.name} 
                  onChange={(e) => {
                    const updatedPlayers = [...editingPlayers];
                    updatedPlayers[index].name = e.target.value;
                    setEditingPlayers(updatedPlayers);
                  }}
                />
              </div>
            ))}
            
            <div className="button-group">
              <button className="btn-ghost" onClick={() => setShowPlayerSettings(false)}>Cancel</button>
              <button className="btn-primary" onClick={savePlayerSettings}>Save contestants</button>
            </div>
          </div>
        </div>
      )}
      </div>
    </>
  );
}
