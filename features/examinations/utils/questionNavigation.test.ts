import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findNextUnansweredQuestionIndex,
  measuredQuestionContentY,
  measuredQuestionScrollOffset,
  questionNumberToIndex,
} from './questionNavigation';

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
