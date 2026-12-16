import { afterEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useViewerAuth } from '../ViewerAuthContext';
import { ViewerAuthProvider } from '../ViewerAuthProvider';
import { dropAnyPhoto, heldPhoto, holdPhoto } from '../../lib/sharePhoto';

/** B19 - a score photo waiting for its game goes when the player signs out. */
function LogOut() {
  const { logoutPlayer } = useViewerAuth();
  return <button onClick={logoutPlayer}>out</button>;
}

afterEach(() => dropAnyPhoto());

describe('signing out', () => {
  it('drops the waiting photo', () => {
    holdPhoto(new File(['x'], 'a.jpg', { type: 'image/jpeg' }));
    render(<ViewerAuthProvider><LogOut /></ViewerAuthProvider>);
    expect(heldPhoto()).not.toBeNull();
    fireEvent.click(screen.getByText('out'));
    expect(heldPhoto()).toBeNull();
  });
});
