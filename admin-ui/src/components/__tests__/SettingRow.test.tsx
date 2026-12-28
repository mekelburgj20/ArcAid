import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SettingSwitchRow } from '../SettingRow';

/** G22: jsdom has no layout, so this pins the classes that keep the switch beside its text. */
describe('SettingRow', () => {
  it('a switch row keeps the switch beside its text at every width, and the switch never shrinks', () => {
    render(
      <SettingSwitchRow label="Kiosk Mode" help="Shows the kiosk page.">
        <button type="button">switch</button>
      </SettingSwitchRow>,
    );
    const row = screen.getByText('Kiosk Mode').closest('[data-setting-row]') as HTMLElement;
    expect(row.dataset.settingRow).toBe('switch');
    expect(row.className).toContain('flex items-center justify-between');
    expect(row.className).not.toContain('flex-col');
    expect(screen.getByText('Shows the kiosk page.')).toBeInTheDocument();
    expect(screen.getByText('Kiosk Mode').parentElement!.className).toContain('min-w-0');
    expect(screen.getByRole('button', { name: 'switch' }).parentElement!.className).toContain('shrink-0');
  });
});
