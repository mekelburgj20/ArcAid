import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SettingChoiceRow, SettingFieldRow, SettingSwitchRow } from '../SettingRow';

/**
 * G22 (phone slice): Room Settings rows stack on a phone and sit side by side
 * from `sm`. jsdom has no layout, so these pin the classes that decide it.
 */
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

  it('a choice row stacks its select under the text below sm and sits beside it from sm', () => {
    render(
      <SettingChoiceRow label="Room timezone" help="Every schedule defaults to this zone.">
        <select aria-label="zone"><option>America/Chicago</option></select>
      </SettingChoiceRow>,
    );
    const row = screen.getByText('Room timezone').closest('[data-setting-row]') as HTMLElement;
    expect(row.className.split(' ')).toEqual(expect.arrayContaining(['flex', 'flex-col', 'sm:flex-row', 'sm:items-center', 'sm:justify-between']));
    expect(row).toContainElement(screen.getByRole('combobox', { name: 'zone' }));
  });

  it('a field row puts the label on top below sm and the 16rem label beside the input from sm', () => {
    render(
      <SettingFieldRow label="Guild ID" htmlFor="guild">
        <input id="guild" />
        <button type="button">Show</button>
      </SettingFieldRow>,
    );
    const label = screen.getByText('Guild ID');
    expect(label.tagName).toBe('LABEL');
    expect(screen.getByLabelText('Guild ID')).toBeInTheDocument();
    expect(label.className.split(' ')).toEqual(expect.arrayContaining(['sm:w-64', 'sm:shrink-0', 'wrap-anywhere']));
    expect(label.className.split(' ')).not.toContain('w-64');
    const row = label.closest('[data-setting-row]') as HTMLElement;
    expect(row.className.split(' ')).toEqual(expect.arrayContaining(['flex-col', 'sm:flex-row']));
    // The input and its button share one line under the label.
    const control = screen.getByRole('button', { name: 'Show' }).parentElement as HTMLElement;
    expect(control).toContainElement(screen.getByLabelText('Guild ID'));
    expect(control.className.split(' ')).toEqual(expect.arrayContaining(['flex', 'min-w-0', 'sm:flex-1']));
  });
});
