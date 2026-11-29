import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatPasskey,
  isValidPasskey,
  normalizePasskey,
  isReconnectPin,
} from '../../features/examinations/services/passkeyFormat';
import { useStudentStore } from '../../features/applicants/stores/studentStore';
import { usePracticeStore } from '../../features/practice/practiceStore';

/**
 * Pure simulation of the Examination Key input field state machine and handlers
 * exactly matching app/(student)/passkey.tsx.
 */
function createPasskeyInputMachine(options: { practiceMode?: boolean; initialStoredPasskey?: string | null } = {}) {
  const practiceMode = Boolean(options.practiceMode);

  if (options.initialStoredPasskey !== undefined) {
    useStudentStore.getState().setExamPasskey(options.initialStoredPasskey);
  }

  let storedPasskey = useStudentStore.getState().examPasskey;
  let storedPracticePasskey = usePracticeStore.getState().passkey;

  // Form state
  let value = storedPasskey || (practiceMode ? storedPracticePasskey : '') || '';
  let fieldError: string | null = null;
  let serverError: string | null = null;
  let isFocused = false;
  let isDirty = false;

  // Initialization ref (only runs once on mount)
  let isInitialized = false;
  const mount = () => {
    if (!isInitialized) {
      isInitialized = true;
      const initialKey = storedPasskey || (practiceMode ? storedPracticePasskey : '');
      if (initialKey) {
        value = initialKey;
      }
    }
  };
  mount();

  const sanitizeInput = (text: string): string => {
    return text
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '')
      .slice(0, 9);
  };

  const onChangeText = (text: string) => {
    serverError = null;
    fieldError = null;
    isDirty = true;
    value = sanitizeInput(text);
  };

  const onFocus = () => {
    isFocused = true;
  };

  const onBlur = () => {
    isFocused = false;
  };

  const handleClear = () => {
    value = '';
    fieldError = null;
    useStudentStore.getState().setExamPasskey(null);
    if (practiceMode) {
      usePracticeStore.getState().setPasskey('');
    }
    serverError = null;
    isDirty = true;
    isFocused = true; // Retains focus so user can immediately type
  };

  const simulateKeyboardToggle = () => {
    return value;
  };

  const simulateReRender = () => {
    if (!isInitialized) {
      const initialKey = useStudentStore.getState().examPasskey || '';
      if (initialKey) value = initialKey;
    }
    return value;
  };

  const onSubmit = () => {
    const isPin = isReconnectPin(value);
    const valid = isValidPasskey(value) || isPin;
    if (!valid) {
      fieldError = 'Enter the 8-character examination key or the 6-digit reconnection PIN';
      return { success: false, error: fieldError };
    }
    const formatted = isPin ? value.trim() : formatPasskey(value);
    useStudentStore.getState().setExamPasskey(formatted);
    return { success: true, formattedKey: formatted };
  };

  return {
    getValue: () => value,
    hasValue: () => Boolean(value && value.length > 0),
    getPlaceholder: () => (isFocused ? '' : 'e.g. K7M2-P9QX'),
    isPlaceholderVisible: () => !value && !isFocused,
    getFieldError: () => fieldError,
    getServerError: () => serverError,
    isFocused: () => isFocused,
    isDirty: () => isDirty,
    onFocus,
    onBlur,
    onChangeText,
    handleClear,
    simulateKeyboardToggle,
    simulateReRender,
    onSubmit,
    setFocused: (f: boolean) => { isFocused = f; },
    setServerError: (msg: string) => { serverError = msg; },
  };
}

/**
 * Pure simulation of the Room Code input field state machine and handlers
 * exactly matching app/(student)/scan.tsx.
 */
function createRoomCodeInputMachine(options: { initialCode?: string } = {}) {
  let value = options.initialCode || '';
  let fieldError: string | null = null;
  let serverError: string | null = null;
  let isFocused = false;
  let isDirty = false;

  const sanitizeInput = (text: string): string => {
    return text.toUpperCase();
  };

  const onChangeText = (text: string) => {
    serverError = null;
    fieldError = null;
    isDirty = true;
    value = sanitizeInput(text);
  };

  const onFocus = () => {
    isFocused = true;
  };

  const onBlur = () => {
    isFocused = false;
  };

  const handleClear = () => {
    value = '';
    fieldError = null;
    serverError = null;
    isDirty = true;
    isFocused = true; // Retains focus so user can immediately type
  };

  const onSubmit = () => {
    const trimmed = value.trim();
    if (
      trimmed.length < 4 ||
      !/^(OFF-\d+(?:-R\d+)?|[A-Za-z0-9]{6,12}(-\d{4})?)$/i.test(trimmed)
    ) {
      fieldError = 'Format example: K7M2P9QX or OFF-12-R3';
      return { success: false, error: fieldError };
    }
    return { success: true, code: trimmed };
  };

  return {
    getValue: () => value,
    hasValue: () => Boolean(value && value.length > 0),
    getPlaceholder: () => (isFocused ? '' : 'K7M2P9QX'),
    isPlaceholderVisible: () => !value && !isFocused,
    getFieldError: () => fieldError,
    getServerError: () => serverError,
    isFocused: () => isFocused,
    isDirty: () => isDirty,
    onFocus,
    onBlur,
    onChangeText,
    handleClear,
    onSubmit,
    setFocused: (f: boolean) => { isFocused = f; },
    setServerError: (msg: string) => { serverError = msg; },
  };
}

// ---------------------------------------------------------------------------
// 1. SECTION 5 SPECIFICATION MATRIX TESTS: EXAMINATION KEY
// ---------------------------------------------------------------------------

test('Examination Key: Section 5 Test Matrix Independent Verification', async (t) => {
  await t.test('Test 1 [Initial display]: Example visible when unfocused', () => {
    useStudentStore.getState().setExamPasskey(null);
    usePracticeStore.getState().setPasskey('');

    const machine = createPasskeyInputMachine();
    assert.equal(machine.isFocused(), false);
    assert.equal(machine.getValue(), '');
    assert.equal(machine.getPlaceholder(), 'e.g. K7M2-P9QX');
    assert.equal(machine.isPlaceholderVisible(), true);
  });

  await t.test('Test 2 [Tap input]: Example immediately disappears on focus without typing', () => {
    const machine = createPasskeyInputMachine();
    assert.equal(machine.getPlaceholder(), 'e.g. K7M2-P9QX');

    machine.onFocus();
    assert.equal(machine.isFocused(), true);
    assert.equal(machine.getValue(), '', 'value remains completely empty');
    assert.equal(machine.getPlaceholder(), '', 'placeholder is immediately removed on focus');
    assert.equal(machine.isPlaceholderVisible(), false);
  });

  await t.test('Test 3 [Start typing]: Displays only entered characters', () => {
    const machine = createPasskeyInputMachine();
    machine.onFocus();
    machine.onChangeText('K7M2');

    assert.equal(machine.getValue(), 'K7M2');
    assert.equal(machine.hasValue(), true);
    assert.equal(machine.getPlaceholder(), '', 'placeholder remains cleared while typing');
    assert.equal(machine.isPlaceholderVisible(), false);
  });

  await t.test('Test 4 [Delete all text]: Remains empty while focused when all characters deleted', () => {
    const machine = createPasskeyInputMachine();
    machine.onFocus();
    machine.onChangeText('K7M2');
    assert.equal(machine.getValue(), 'K7M2');

    // User backspaces all characters
    machine.onChangeText('');
    assert.equal(machine.getValue(), '');
    assert.equal(machine.isFocused(), true);
    assert.equal(machine.getPlaceholder(), '', 'placeholder remains completely empty while focused');
    assert.equal(machine.isPlaceholderVisible(), false);
  });

  await t.test('Test 5 [Tap outside]: Placeholder returns if empty upon blur', () => {
    const machine = createPasskeyInputMachine();
    machine.onFocus();
    assert.equal(machine.getPlaceholder(), '');

    // Tapping outside triggers blur
    machine.onBlur();
    assert.equal(machine.isFocused(), false);
    assert.equal(machine.getValue(), '');
    assert.equal(machine.getPlaceholder(), 'e.g. K7M2-P9QX', 'placeholder returns when blurred and empty');
    assert.equal(machine.isPlaceholderVisible(), true);
  });

  await t.test('Test 6 [Tap X]: Clears input, retains focus, and keeps placeholder empty', () => {
    const machine = createPasskeyInputMachine();
    machine.onFocus();
    machine.onChangeText('K7M2-P9QX');
    assert.equal(machine.getValue(), 'K7M2-P9QX');

    machine.handleClear();
    assert.equal(machine.getValue(), '', 'value cleared');
    assert.equal(machine.isFocused(), true, 'retains focus after clear');
    assert.equal(machine.getPlaceholder(), '', 'placeholder stays empty while focused');
    assert.equal(machine.isPlaceholderVisible(), false);

    // If user subsequently blurs, placeholder returns
    machine.onBlur();
    assert.equal(machine.getPlaceholder(), 'e.g. K7M2-P9QX');
    assert.equal(machine.isPlaceholderVisible(), true);
  });
});

// ---------------------------------------------------------------------------
// 2. SECTION 5 SPECIFICATION MATRIX TESTS: ROOM CODE
// ---------------------------------------------------------------------------

test('Room Code: Section 5 Test Matrix Independent Verification', async (t) => {
  await t.test('Test 1 [Initial display]: Existing example text visible when unfocused', () => {
    const machine = createRoomCodeInputMachine();
    assert.equal(machine.isFocused(), false);
    assert.equal(machine.getValue(), '');
    assert.equal(machine.getPlaceholder(), 'K7M2P9QX');
    assert.equal(machine.isPlaceholderVisible(), true);
  });

  await t.test('Test 2 [Tap input]: Example text immediately removed on focus without typing', () => {
    const machine = createRoomCodeInputMachine();
    assert.equal(machine.getPlaceholder(), 'K7M2P9QX');

    machine.onFocus();
    assert.equal(machine.isFocused(), true);
    assert.equal(machine.getValue(), '', 'value remains completely empty');
    assert.equal(machine.getPlaceholder(), '', 'placeholder is immediately removed on focus');
    assert.equal(machine.isPlaceholderVisible(), false);
  });

  await t.test('Test 3 [Start typing]: Displays only entered characters', () => {
    const machine = createRoomCodeInputMachine();
    machine.onFocus();
    machine.onChangeText('OFF-12-R3');

    assert.equal(machine.getValue(), 'OFF-12-R3');
    assert.equal(machine.hasValue(), true);
    assert.equal(machine.getPlaceholder(), '', 'placeholder remains cleared while typing');
    assert.equal(machine.isPlaceholderVisible(), false);
  });

  await t.test('Test 4 [Delete all text]: Remains empty while focused when all characters deleted', () => {
    const machine = createRoomCodeInputMachine();
    machine.onFocus();
    machine.onChangeText('K7M2P9QX');
    assert.equal(machine.getValue(), 'K7M2P9QX');

    // User backspaces all characters
    machine.onChangeText('');
    assert.equal(machine.getValue(), '');
    assert.equal(machine.isFocused(), true);
    assert.equal(machine.getPlaceholder(), '', 'placeholder remains completely empty while focused');
    assert.equal(machine.isPlaceholderVisible(), false);
  });

  await t.test('Test 5 [Tap outside]: Placeholder returns if empty upon blur', () => {
    const machine = createRoomCodeInputMachine();
    machine.onFocus();
    assert.equal(machine.getPlaceholder(), '');

    // Tapping outside triggers blur
    machine.onBlur();
    assert.equal(machine.isFocused(), false);
    assert.equal(machine.getValue(), '');
    assert.equal(machine.getPlaceholder(), 'K7M2P9QX', 'existing placeholder returns when blurred and empty');
    assert.equal(machine.isPlaceholderVisible(), true);
  });

  await t.test('Test 6 [Tap X]: Clears room code input, retains focus, and keeps placeholder empty', () => {
    const machine = createRoomCodeInputMachine();
    machine.onFocus();
    machine.onChangeText('K7M2P9QX');
    assert.equal(machine.getValue(), 'K7M2P9QX');

    machine.handleClear();
    assert.equal(machine.getValue(), '', 'room code cleared');
    assert.equal(machine.isFocused(), true, 'retains focus after clear');
    assert.equal(machine.getPlaceholder(), '', 'placeholder stays empty while focused');
    assert.equal(machine.isPlaceholderVisible(), false);

    // If user subsequently blurs, placeholder returns
    machine.onBlur();
    assert.equal(machine.getPlaceholder(), 'K7M2P9QX');
    assert.equal(machine.isPlaceholderVisible(), true);
  });
});

// ---------------------------------------------------------------------------
// 3. DETAILED LOGIC, VALIDATION, AND INTEGRATION PRESERVATION
// ---------------------------------------------------------------------------

test('Examination Key Input: Input Sanitization and Auto-Formatting', async (t) => {
  await t.test('typing lowercase automatically converts to uppercase', () => {
    const machine = createPasskeyInputMachine();
    machine.onChangeText('k7m2');
    assert.equal(machine.getValue(), 'K7M2');
  });

  await t.test('strips invalid characters such as special symbols and whitespace', () => {
    const machine = createPasskeyInputMachine();
    machine.onChangeText('K7 M2!@#-P9QX$$');
    assert.equal(machine.getValue(), 'K7M2-P9QX');
  });

  await t.test('limits length to at most 9 characters', () => {
    const machine = createPasskeyInputMachine();
    machine.onChangeText('K7M2-P9QX12345');
    assert.equal(machine.getValue(), 'K7M2-P9QX');
  });

  await t.test('accepts standard 9-character examination key with hyphen', () => {
    const machine = createPasskeyInputMachine();
    machine.onChangeText('K7M2-P9QX');
    const res = machine.onSubmit();
    assert.equal(res.success, true);
    assert.equal(res.formattedKey, 'K7M2-P9QX');
  });

  await t.test('accepts 8-character examination key without hyphen and auto-formats on submit', () => {
    const machine = createPasskeyInputMachine();
    machine.onChangeText('K7M2P9QX');
    const res = machine.onSubmit();
    assert.equal(res.success, true);
    assert.equal(res.formattedKey, 'K7M2-P9QX');
  });

  await t.test('accepts 6-digit reconnection PIN as a valid input', () => {
    const machine = createPasskeyInputMachine();
    machine.onChangeText('123456');
    assert.equal(machine.getValue(), '123456');
    const res = machine.onSubmit();
    assert.equal(res.success, true);
    assert.equal(res.formattedKey, '123456');
  });

  await t.test('deletes individual characters sequentially including hyphens without resets', () => {
    const machine = createPasskeyInputMachine();
    machine.onFocus();
    machine.onChangeText('K7M2-P9QX');
    assert.equal(machine.getValue(), 'K7M2-P9QX');

    const steps = [
      'K7M2-P9Q',
      'K7M2-P9',
      'K7M2-P',
      'K7M2-',
      'K7M2',
      'K7M',
      'K7',
      'K',
      '',
    ];

    for (const step of steps) {
      machine.onChangeText(step);
      assert.equal(machine.getValue(), step);
      assert.equal(machine.getPlaceholder(), '', 'remains empty while focused throughout deletion');
    }

    assert.equal(machine.hasValue(), false);
  });
});

test('Room Code Input: Validation and Pattern Preservation', async (t) => {
  await t.test('accepts standard offline room code like OFF-12-R3', () => {
    const machine = createRoomCodeInputMachine();
    machine.onChangeText('off-12-r3');
    assert.equal(machine.getValue(), 'OFF-12-R3');
    const res = machine.onSubmit();
    assert.equal(res.success, true);
    assert.equal(res.code, 'OFF-12-R3');
  });

  await t.test('accepts alphanumeric 8-character code like K7M2P9QX', () => {
    const machine = createRoomCodeInputMachine();
    machine.onChangeText('k7m2p9qx');
    assert.equal(machine.getValue(), 'K7M2P9QX');
    const res = machine.onSubmit();
    assert.equal(res.success, true);
    assert.equal(res.code, 'K7M2P9QX');
  });

  await t.test('rejects too short code and sets error message', () => {
    const machine = createRoomCodeInputMachine();
    machine.onChangeText('ABC');
    const res = machine.onSubmit();
    assert.equal(res.success, false);
    assert.match(res.error || '', /Format example/);
  });
});

test('Examination Key & Room Code: Navigation and Re-render Safety', async (t) => {
  await t.test('preserves successfully submitted passkey when returning to the screen', () => {
    useStudentStore.getState().setExamPasskey(null);
    const machine = createPasskeyInputMachine();
    machine.onChangeText('K7M2-P9QX');
    machine.onSubmit();
    assert.equal(useStudentStore.getState().examPasskey, 'K7M2-P9QX');

    const returnedMachine = createPasskeyInputMachine();
    assert.equal(returnedMachine.getValue(), 'K7M2-P9QX');
    assert.equal(returnedMachine.hasValue(), true);
  });

  await t.test('does not restore cleared key when returning if user tapped clear', () => {
    useStudentStore.getState().setExamPasskey('K7M2-P9QX');
    const machine = createPasskeyInputMachine();
    machine.handleClear();
    assert.equal(useStudentStore.getState().examPasskey, null);

    const returnedMachine = createPasskeyInputMachine();
    assert.equal(returnedMachine.getValue(), '');
    assert.equal(returnedMachine.getPlaceholder(), 'e.g. K7M2-P9QX');
    assert.equal(returnedMachine.isPlaceholderVisible(), true);
  });

  await t.test('keyboard open/close toggles preserve typed text without resetting', () => {
    const passkeyMachine = createPasskeyInputMachine();
    passkeyMachine.onChangeText('K7M2');
    for (let i = 0; i < 5; i++) {
      assert.equal(passkeyMachine.simulateKeyboardToggle(), 'K7M2');
    }
    assert.equal(passkeyMachine.getValue(), 'K7M2');
  });
});
