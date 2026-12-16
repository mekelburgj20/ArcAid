import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import DiscordLoginButton from '../DiscordLoginButton';
import GoogleLoginButton from '../GoogleLoginButton';

/** B52 - on a phone the word is hidden (`hidden sm:inline`), so the name must not depend on it. */
describe('login buttons', () => {
  it('Discord and Google each have their own accessible name', () => {
    const discord = vi.fn();
    render(<><DiscordLoginButton onClick={discord} /><GoogleLoginButton onClick={() => {}} /></>);
    fireEvent.click(screen.getByRole('button', { name: 'Login with Discord' }));
    expect(discord).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Login with Google' })).toBeInTheDocument();
  });

  it('a custom label is carried into the name', () => {
    render(<><DiscordLoginButton onClick={() => {}} label="Sign in" /><GoogleLoginButton onClick={() => {}} label="Sign in" /></>);
    expect(screen.getByRole('button', { name: 'Sign in with Discord' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
  });
});
