import assert from 'node:assert/strict';
import test from 'node:test';
import React, { type ReactElement, type ReactNode } from 'react';
import { ErrorBoundary } from './ErrorBoundary';

function collectText(node: ReactNode): string[] {
  if (typeof node === 'string') return [node];
  if (Array.isArray(node)) return node.flatMap(collectText);
  if (!React.isValidElement(node)) return [];
  return collectText((node as ReactElement<{ children?: ReactNode }>).props.children);
}

test('simulated render error shows the clean exam fallback without raw error text', () => {
  const renderError = new Error('Raw exception and stack must not be visible');
  const boundary = new ErrorBoundary({
    children: React.createElement('Text'),
    fallbackTitle: 'Something went wrong.',
    fallbackMessage: 'Tap to return to your exam',
    fallbackActionLabel: 'Tap to return to your exam',
  });

  assert.deepEqual(ErrorBoundary.getDerivedStateFromError(renderError), { hasError: true });
  boundary.state = { hasError: true };

  const fallback = boundary.render();
  const visibleText = collectText(fallback);

  assert.ok(visibleText.includes('Something went wrong.'));
  assert.ok(visibleText.includes('Tap to return to your exam'));
  assert.ok(visibleText.every((text) => !text.includes(renderError.message)));
});
