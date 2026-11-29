import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { act, renderRouter, screen, waitFor } from 'expo-router/testing-library';
import { AppState, Platform } from 'react-native';

import { getMe } from '@/api/me';
import {
  RESTOCK_CHECK_MS,
  RESTOCK_NOTIFICATION,
  alertMessages,
  newAlerts,
} from '@/hooks/useRestockAlerts';
import type { RestockAlert } from '@/types/restock';
import type { Role, StoreRoleSummary } from '@/types/user';

// Low-stock notifications: while staff who can see restock alerts have the app open, it checks
// GET .../restock/alerts every 30 seconds and when it comes back to the front, and notifies about
// products that weren't low or out at the last check. expo-notifications is mocked
// (__mocks__/expo-notifications.ts), so these tests check what would have been shown.

const getMeMock = jest.mocked(getMe);
const schedule = jest.mocked(Notifications.scheduleNotificationAsync);

const QUANTICO = 4;
const MANAGER: StoreRoleSummary = {
  id: 1,
  name: 'Manager',
  permissions: ['edit_stock', 'view_restock', 'request_restock'],
};
const WORKER: StoreRoleSummary = { id: 2, name: 'Worker', permissions: ['edit_stock'] };

const chips: RestockAlert = { product_id: 1, name: 'Sample Chips', status: 'out', quantity: 0 };
const cola: RestockAlert = { product_id: 2, name: 'Cola 12 oz', status: 'low', quantity: 3 };
const water: RestockAlert = { product_id: 3, name: 'Spring Water', status: 'low', quantity: 2 };
const gum: RestockAlert = { product_id: 4, name: 'Mint Gum', status: 'low', quantity: 1 };

/** What GET .../restock/alerts answers right now. */
let alerts: RestockAlert[] = [];

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const fetchMock = jest.fn(async (url: string) => {
  const { pathname } = new URL(url);
  if (pathname === `/staff/stores/${QUANTICO}/restock/alerts`) return jsonResponse(200, alerts);
  if (pathname === `/staff/stores/${QUANTICO}/restock/summary`) {
    return jsonResponse(200, { out: 1, low: 0, open_requests: 0, default_reorder_point: 5 });
  }
  if (pathname.startsWith(`/staff/stores/${QUANTICO}/`)) return jsonResponse(200, []);
  if (pathname === '/locations') {
    return jsonResponse(200, [
      { id: QUANTICO, name: 'Quantico MCX', slug: 'quantico-mcx', address: null, hours: null },
    ]);
  }
  return jsonResponse(404, { code: 'not_found', message: 'Not Found' });
});
const originalFetch = globalThis.fetch;

const alertChecks = () =>
  fetchMock.mock.calls.filter(([url]) => new URL(url).pathname.endsWith('/restock/alerts')).length;

function signedInAs(role: Role, storeRole: StoreRoleSummary | null = null) {
  getMeMock.mockResolvedValue({
    ok: true,
    status: 200,
    data: {
      id: 'user-1',
      email: 'me@example.com',
      role,
      store_id: storeRole ? QUANTICO : null,
      store_role: storeRole,
    },
  });
}

/** Signs in as Quantico's Manager and waits for the first check (which never notifies). */
async function openAsManager() {
  signedInAs('staff', MANAGER);
  renderRouter('src/app', { initialUrl: '/' });
  await waitFor(() => expect(alertChecks()).toBe(1));
}

/** Lets 30 seconds pass, then waits for that check to finish. */
async function nextCheck() {
  const before = alertChecks();
  await act(() => jest.advanceTimersByTimeAsync(RESTOCK_CHECK_MS));
  await waitFor(() => expect(alertChecks()).toBe(before + 1));
  await act(() => jest.advanceTimersByTimeAsync(0)); // its notifications, after the fetch
}

const titles = () => schedule.mock.calls.map(([request]) => request.content.title);

beforeEach(async () => {
  jest.useFakeTimers();
  await AsyncStorage.clear();
  alerts = [];
  schedule.mockClear();
  fetchMock.mockClear();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  jest.useRealTimers();
  getMeMock.mockReset();
  signedInAs('user'); // what jest.setup.ts gives every other test
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe('which products to notify about', () => {
  it('picks products that are newly low or out, or went from low to out', () => {
    const seen = { 1: 'out', 2: 'low', 3: 'low' } as const;
    const now = [chips, { ...cola, status: 'out' as const, quantity: 0 }, water, gum];

    expect(newAlerts(seen, now).map((alert) => alert.name)).toEqual(['Cola 12 oz', 'Mint Gum']);
  });

  it('writes one notification per product, or one for more than three', () => {
    expect(alertMessages([chips, cola])).toEqual([
      { title: 'Out of stock: Sample Chips', body: 'Tap to see what to reorder.' },
      { title: 'Running low: Cola 12 oz', body: '3 left. Tap to see what to reorder.' },
    ]);
    expect(alertMessages([chips, cola, water, gum])).toEqual([
      {
        title: '4 products need restocking',
        body: 'Sample Chips, Cola 12 oz and 2 more. Tap to see what to reorder.',
      },
    ]);
  });
});

describe('staff who can see restock alerts', () => {
  it("stay quiet about what's already low when they sign in, then hear about new ones once", async () => {
    alerts = [chips];
    await openAsManager();
    expect(schedule).not.toHaveBeenCalled();

    alerts = [chips, cola];
    await nextCheck();
    expect(titles()).toEqual(['Running low: Cola 12 oz']);
    expect(schedule.mock.calls[0][0].content.data).toEqual({
      kind: RESTOCK_NOTIFICATION,
      userId: 'user-1', // the mocked session's user
    });

    await nextCheck(); // still low: no second notification
    expect(titles()).toEqual(['Running low: Cola 12 oz']);
  });

  it('hear again when a product runs out, and when it runs low again after a restock', async () => {
    alerts = [cola];
    await openAsManager();

    alerts = [{ ...cola, status: 'out', quantity: 0 }];
    await nextCheck();
    alerts = []; // restocked
    await nextCheck();
    alerts = [cola];
    await nextCheck();

    expect(titles()).toEqual(['Out of stock: Cola 12 oz', 'Running low: Cola 12 oz']);
  });

  it('get one notification when many products run low at once', async () => {
    await openAsManager();

    alerts = [chips, cola, water, gum];
    await nextCheck();

    expect(titles()).toEqual(['4 products need restocking']);
  });

  it('hear about a product again if its notification failed to show', async () => {
    await openAsManager();

    alerts = [cola];
    schedule.mockRejectedValueOnce(new Error('could not show'));
    await nextCheck();
    await nextCheck();

    expect(titles()).toEqual(['Running low: Cola 12 oz', 'Running low: Cola 12 oz']);
  });

  it('are checked again when the app comes back to the front', async () => {
    await openAsManager();

    alerts = [cola];
    await comeBackToTheFront();

    await waitFor(() => expect(titles()).toEqual(['Running low: Cola 12 oz']));
  });

  it('are checked once they turn notifications on, but not before', async () => {
    const permissions = jest.mocked(Notifications.getPermissionsAsync);
    permissions.mockResolvedValueOnce({
      granted: false,
      canAskAgain: false,
      status: 'denied',
      expires: 'never',
    } as Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>);
    signedInAs('staff', MANAGER);
    renderRouter('src/app', { initialUrl: '/' });
    await screen.findByText('What are you shopping for?');
    await act(() => jest.advanceTimersByTimeAsync(RESTOCK_CHECK_MS));
    expect(alertChecks()).toBe(0);

    // They turn them on in Settings and come back (the mock now answers granted).
    await comeBackToTheFront();

    await waitFor(() => expect(alertChecks()).toBe(1));
  });

  it('open My store on Restock when they tap a notification', async () => {
    await openAsManager();

    await act(async () => tap({ kind: RESTOCK_NOTIFICATION, userId: 'user-1' }));

    expect(screen).toHavePathname('/my-store');
    expect(await screen.findByRole('tab', { name: 'Restock' })).toBeSelected();
  });

  it("open nothing when they tap someone else's notification on a shared phone", async () => {
    await openAsManager();

    await act(async () => tap({ kind: RESTOCK_NOTIFICATION, userId: 'someone-else' }));

    expect(screen).toHavePathname('/');
  });
});

/** Tells the app it came back to the front, as AppState would. */
async function comeBackToTheFront() {
  // React Native's Jest setup already mocks AppState; this calls every listener it was given
  // (ones from earlier tests have stopped, so they do nothing).
  const listen = jest.mocked(AppState.addEventListener);
  await act(async () => {
    for (const [type, onChange] of listen.mock.calls) {
      if (type === 'change') onChange('active');
    }
  });
}

/** Taps a notification with this data, as expo-notifications would report it. */
function tap(data: Record<string, unknown>) {
  const onTap = jest
    .mocked(Notifications.addNotificationResponseReceivedListener)
    .mock.calls.at(-1)![0];
  onTap({
    notification: { request: { content: { data } } },
  } as unknown as Notifications.NotificationResponse);
}

describe('the web app', () => {
  it("works without notifications, which browsers don't support", async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'web');
    jest.mocked(Notifications.getLastNotificationResponse).mockClear();
    jest.mocked(Notifications.addNotificationResponseReceivedListener).mockClear();
    signedInAs('staff', MANAGER);

    renderRouter('src/app', { initialUrl: '/' });
    await screen.findByText('What are you shopping for?');
    await act(() => jest.advanceTimersByTimeAsync(RESTOCK_CHECK_MS));

    expect(alertChecks()).toBe(0);
    expect(Notifications.getLastNotificationResponse).not.toHaveBeenCalled();
    expect(Notifications.addNotificationResponseReceivedListener).not.toHaveBeenCalled();
    os.restore();
  });
});

describe('everyone else', () => {
  it.each([
    ['shoppers', 'user' as Role, null],
    ['staff whose role has no restock alerts', 'staff' as Role, WORKER],
    ['admins, who have no store of their own', 'admin' as Role, null],
  ])("%s aren't checked for", async (_who, role, storeRole) => {
    signedInAs(role, storeRole);
    renderRouter('src/app', { initialUrl: '/' });
    await screen.findByText('What are you shopping for?');
    await act(() => jest.advanceTimersByTimeAsync(RESTOCK_CHECK_MS));

    expect(alertChecks()).toBe(0);
  });
});
