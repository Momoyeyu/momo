import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {apiJson} from '../../services/http';
import {allowObservationForCurrentPet, desktopObservationAvailable, syncDesktopPresence} from '../../services/desktopPresence';
import {recordDesktopConsent} from '../../services/computerClient';
import {desktopAccessChanged, readDesktopAccess, setDesktopConsent} from './permissions';

vi.mock('../../services/http', () => ({
  apiJson: vi.fn(),
  jsonInit: (method: string, body: unknown) => ({method, body: JSON.stringify(body)}),
}));
vi.mock('../../services/desktopPresence', () => ({
  allowObservationForCurrentPet: vi.fn(), desktopObservationAvailable: vi.fn(), syncDesktopPresence: vi.fn(async () => {}),
}));
vi.mock('../../services/computerClient', () => ({readComputer: vi.fn(async () => {}), recordDesktopConsent: vi.fn()}));
vi.mock('../../services/extensionActivities', () => ({refreshActivities: vi.fn(async () => {})}));

beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal('window', new EventTarget()); });
afterEach(() => vi.unstubAllGlobals());

it('discards a late desktop availability result after its caller leaves', async () => {
  let finish!: () => void;
  vi.mocked(apiJson).mockReturnValue(new Promise(resolve => {
    finish = () => resolve({available:true, granted:false});
  }));
  const controller = new AbortController();
  const read = readDesktopAccess(controller.signal);
  controller.abort();
  finish();
  await read;
  expect(desktopObservationAvailable).not.toHaveBeenCalled();
});

it.each(['computer', 'browser'] as const)('withdraws only the selected %s permission', async plugin => {
  vi.mocked(apiJson).mockResolvedValue({available:true, granted:false});
  const changed = vi.fn();
  window.addEventListener(desktopAccessChanged, changed);
  await setDesktopConsent(false, plugin);
  expect(apiJson).toHaveBeenCalledWith('/api/computer/access/consent', {
    method:'PUT', body:JSON.stringify(plugin === 'computer' ? {granted:false} : {granted:false, plugin}),
  });
  expect(changed).toHaveBeenCalledTimes(1);
  if (plugin === 'computer') {
    expect(recordDesktopConsent).toHaveBeenCalledWith(false);
    expect(allowObservationForCurrentPet).toHaveBeenCalledWith(false);
    expect(syncDesktopPresence).toHaveBeenCalledTimes(1);
  } else {
    expect(recordDesktopConsent).not.toHaveBeenCalled();
    expect(allowObservationForCurrentPet).not.toHaveBeenCalled();
    expect(syncDesktopPresence).not.toHaveBeenCalled();
  }
});
