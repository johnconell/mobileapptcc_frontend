import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampQuestionIndex,
  createScrollToIndexFailedHandler,
  findNextUnansweredQuestionIndex,
  measuredQuestionContentY,
  measuredQuestionScrollOffset,
  MODAL_DISMISS_DELAY_MS,
  questionNumberToIndex,
  resolveClampedJumpIndex,
  runSafeJumpCallback,
  safeScrollToIndex,
  scheduleAfterModalDismiss,
} from './questionNavigation';
import { resolveMeasuredJumpTarget } from './measuredQuestionJump';

function makeShuffledQuestionOrder(count: number) {
  const perCategory = count / 5;
  const multiplier = perCategory === 20 ? 13 : 2;
  return Array.from({ length: 5 }, (_, categoryIndex) =>
    Array.from({ length: perCategory }, (_, categorySlot) => {
      const bankNumber = categoryIndex * perCategory + ((categorySlot * multiplier) % perCategory) + 1;
      return {
        id: `bank-question-${bankNumber}`,
        bankNumber,
        number: categoryIndex * perCategory + categorySlot + 1,
        category: categoryIndex,
        height: [64, 138, 420, 92, 256, 76, 184][bankNumber % 7],
      };
    }),
  ).flat();
}

test('navigator numbers resolve to the shuffled displayed position in practice and real exams', () => {
  for (const total of [25, 100]) {
    const questions = makeShuffledQuestionOrder(total);
    const numbers = [...new Set([1, 5, 6, 20, 21, 25, total])];
    const perCategory = total / 5;
    for (let category = 0; category < 5; category += 1) {
      assert.equal(questions.filter((question) => question.category === category).length, perCategory);
    }

    for (const number of numbers) {
      if (number > total) continue;
      const index = questionNumberToIndex(number, total);
      assert.equal(index, number - 1, `Q${number} one-by-one index`);
      assert.equal(questions[index!].number, number, `Q${number} is displayed in one-by-one mode`);

      let measuredY = 0;
      for (let row = 0; row < index!; row += 1) measuredY += questions[row].height;
      const expectedScrollY = Math.max(0, measuredY - 8);
      assert.equal(measuredQuestionScrollOffset(measuredY), expectedScrollY, `Q${number} measured scroll landing`);
      console.info(`[jump-trace] count=${total} mode=one-by-one passed=${number} index=${index} displayed=${index! + 1}`);
      console.info(`[jump-trace] count=${total} mode=scroll passed=${number} index=${index} measuredY=${expectedScrollY}`);
    }

    if (total >= 25) {
      assert.notEqual(questions[24].bankNumber, 25, 'tile Q25 follows displayed order, not its bank number');
    }
  }
});

test('navigator rejects invalid visible numbers instead of targeting a different row', () => {
  assert.equal(questionNumberToIndex(0, 100), null);
  assert.equal(questionNumberToIndex(101, 100), null);
  assert.equal(questionNumberToIndex(2.5, 100), null);
});

test('measured question viewport position resolves to exact content position after scrolling', () => {
  assert.equal(measuredQuestionContentY(144, 1200), 1344);
  assert.equal(measuredQuestionScrollOffset(measuredQuestionContentY(144, 1200)), 1336);
  assert.equal(measuredQuestionContentY(-20, 10), 0);
});

test('next unanswered question number resolves to its exact displayed position', () => {
  for (const total of [25, 100]) {
    const questions = makeShuffledQuestionOrder(total);
    const currentIndex = Math.min(4, total - 1);
    const unanswered = new Set([questions[20].id, questions[total - 1].id]);
    const targetIndex = findNextUnansweredQuestionIndex(
      questions,
      currentIndex,
      (question) => !unanswered.has(question.id),
    );

    assert.equal(targetIndex, 20);
    assert.equal(questionNumberToIndex(targetIndex + 1, total), targetIndex);
    assert.equal(questions[questionNumberToIndex(targetIndex + 1, total)!].id, questions[targetIndex].id);
    assert.equal(questions[targetIndex].number, targetIndex + 1);
    console.info(`[jump-trace] count=${total} mode=next-unanswered passed=${targetIndex + 1} index=${targetIndex} displayed=${questions[targetIndex].number}`);
  }
});

test('scroll mode jumps to 1, 25, 60, and 100 land on the exact measured question', () => {
  const questions = makeShuffledQuestionOrder(100);
  const layouts = new Map<number, { y: number; height: number }>();
  let runningY = 0;
  for (const q of questions) {
    layouts.set(q.number, { y: runningY, height: q.height });
    runningY += q.height;
  }

  for (const num of [1, 25, 60, 100]) {
    const index = resolveClampedJumpIndex(num, questions.length);
    assert.equal(index, num - 1);
    const target = resolveMeasuredJumpTarget(questions, index!, layouts);
    assert.deepEqual(target, {
      status: 'ready',
      index: num - 1,
      questionNumber: num,
      targetY: Math.max(0, layouts.get(num)!.y - 8),
    });
  }
});

test('out-of-range jump indices clamp to 0..total-1 and safeScrollToIndex never throws', () => {
  assert.equal(clampQuestionIndex(-5, 100), 0);
  assert.equal(clampQuestionIndex(0, 100), 0);
  assert.equal(clampQuestionIndex(150, 100), 99);
  assert.equal(clampQuestionIndex(0, 0), null);
  assert.equal(clampQuestionIndex(Number.NaN, 100), null);

  assert.equal(resolveClampedJumpIndex(0, 100), 0);
  assert.equal(resolveClampedJumpIndex(-10, 100), 0);
  assert.equal(resolveClampedJumpIndex(105, 100), 99);
  assert.equal(resolveClampedJumpIndex(1, 0), null);

  const calls: Array<{ index: number; animated?: boolean }> = [];
  assert.equal(
    safeScrollToIndex({ scrollToIndex: (index, animated) => calls.push({ index, animated }) }, 999, 100, false),
    true,
  );
  assert.deepEqual(calls, [{ index: 99, animated: false }]);

  assert.equal(
    safeScrollToIndex(
      {
        scrollToIndex: () => {
          throw new Error('Invariant Violation: scrollToIndex out of range');
        },
      },
      25,
      100,
      false,
    ),
    false,
  );
});

test('onScrollToIndexFailed scrolls to estimated offset then retries scrollToIndex once without throwing', () => {
  const events: string[] = [];
  const scheduledCallbacks: Array<() => void> = [];
  const handler = createScrollToIndexFailedHandler(
    {
      scrollToOffset: ({ offset }) => events.push(`offset:${offset}`),
      scrollToIndex: ({ index }) => events.push(`index:${index}`),
    },
    100,
    50,
    (cb) => {
      scheduledCallbacks.push(cb);
      return 1;
    },
  );

  handler({ index: 120, averageItemLength: 140 });
  assert.deepEqual(events, [`offset:${140 * 99}`]);
  const retry = scheduledCallbacks.shift();
  assert.ok(retry);
  retry();
  assert.deepEqual(events, [`offset:${140 * 99}`, 'index:99']);

  const throwingHandler = createScrollToIndexFailedHandler(
    {
      scrollToOffset: ({ offset }) => events.push(`throw-offset:${offset}`),
      scrollToIndex: () => {
        throw new Error('retry failed');
      },
    },
    10,
    50,
    (cb) => {
      scheduledCallbacks.push(cb);
      return 1;
    },
  );
  throwingHandler({ index: 5, averageItemLength: 100 });
  const throwingRetry = scheduledCallbacks.shift();
  assert.ok(throwingRetry);
  assert.doesNotThrow(throwingRetry);
});

test('resolveClampedJumpIndex handles 1, 30, 31, 60, 93, 99, 100, 0, 101, and NaN', () => {
  assert.equal(resolveClampedJumpIndex(1, 100), 0);
  assert.equal(resolveClampedJumpIndex(30, 100), 29);
  assert.equal(resolveClampedJumpIndex(31, 100), 30);
  assert.equal(resolveClampedJumpIndex(60, 100), 59);
  assert.equal(resolveClampedJumpIndex(93, 100), 92);
  assert.equal(resolveClampedJumpIndex(99, 100), 98);
  assert.equal(resolveClampedJumpIndex(100, 100), 99);
  assert.equal(resolveClampedJumpIndex(0, 100), 0);
  assert.equal(resolveClampedJumpIndex(101, 100), 99);
  assert.equal(resolveClampedJumpIndex(Number.NaN, 100), null);
});

test('jump sheet callback is not called before the modal dismiss delay', () => {
  let called = false;
  let frameCb: (() => void) | null = null;
  let timeoutCb: (() => void) | null = null;
  let recordedDelay = -1;

  scheduleAfterModalDismiss(
    () => {
      called = true;
    },
    MODAL_DISMISS_DELAY_MS,
    (cb) => {
      frameCb = cb;
      return 1;
    },
    (cb, ms) => {
      timeoutCb = cb;
      recordedDelay = ms;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
  );

  // Before frame and delay fire, callback has NOT run
  assert.equal(called, false);
  assert.ok(frameCb);
  (frameCb as () => void)();
  assert.equal(called, false);
  assert.equal(recordedDelay, MODAL_DISMISS_DELAY_MS);
  assert.ok(timeoutCb);

  // Only after the dismiss delay expires does the callback run
  (timeoutCb as () => void)();
  assert.equal(called, true);
});

test('thrown error in jump callback is caught and logged, not rethrown', () => {
  const logged: string[] = [];
  let succeeded = true;

  assert.doesNotThrow(() => {
    succeeded = runSafeJumpCallback(
      () => {
        throw new Error('simulated jump failure');
      },
      (msg) => logged.push(msg),
    );
  });

  assert.equal(succeeded, false);
  assert.deepEqual(logged, ['simulated jump failure']);
});

