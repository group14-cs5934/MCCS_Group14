import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { useRouter } from 'expo-router';
import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';

import { getRestockAlerts } from '@/api/restock';
import { useAuth } from '@/auth';
import type { RestockAlert } from '@/types/restock';
import { PERMISSIONS } from '@/types/user';

// Low-stock notifications for store staff. While the app is open, it asks the API what's low or
// out at their store every RESTOCK_CHECK_MS and whenever the app comes back to the front, and
// notifies about products that weren't in the last answer. These are local notifications (shown
// by the app itself), so they work in Expo Go; a closed app catches up when it's next opened.

/** How often the app checks while it's open. */
export const RESTOCK_CHECK_MS = 30_000;
/** Up to this many newly low products each get a notification; more share one. */
export const MAX_SEPARATE_NOTIFICATIONS = 3;
/** Marks our notifications, so a tap on one opens the Restock section. */
export const RESTOCK_NOTIFICATION = 'restock-alert';

const ANDROID_CHANNEL = 'restock';

/** What the last check saw: each low or out product's status, by product ID. */
export type SeenAlerts = Record<string, RestockAlert['status']>;

/** Saved per user and store, so people sharing a phone, or moving stores, each start fresh. */
const storageKey = (userId: string, storeId: number) => `restock-alerts:${userId}:${storeId}`;

/**
 * The products to notify about: low or out now but not at the last check, or low then and out
 * now. A product that was restocked isn't in `seen` any more, so running low again notifies again.
 */
export function newAlerts(seen: SeenAlerts, current: RestockAlert[]): RestockAlert[] {
  return current.filter((alert) => {
    const before = seen[alert.product_id];
    return before === undefined || (before === 'low' && alert.status === 'out');
  });
}

/** What to remember after a check. */
export function toSeen(current: RestockAlert[]): SeenAlerts {
  return Object.fromEntries(current.map((alert) => [alert.product_id, alert.status]));
}

/** The notifications for newly low or out products: one each, or a single one for many. */
export function alertMessages(fresh: RestockAlert[]): { title: string; body: string }[] {
  const tap = 'Tap to see what to reorder.';
  if (fresh.length > MAX_SEPARATE_NOTIFICATIONS) {
    const [first, second] = fresh;
    return [
      {
        title: `${fresh.length} products need restocking`,
        body: `${first.name}, ${second.name} and ${fresh.length - 2} more. ${tap}`,
      },
    ];
  }
  return fresh.map((alert) =>
    alert.status === 'out'
      ? { title: `Out of stock: ${alert.name}`, body: tap }
      : {
          title: `Running low: ${alert.name}`,
          body: `${alert.quantity === null ? 'Only a few' : alert.quantity} left. ${tap}`,
        },
  );
}

/** The last check's answer, or null before the first one. Throws if storage can't be read, so a
 * read error skips that check instead of passing for a first one (which notifies about nothing). */
async function loadSeen(key: string): Promise<SeenAlerts | null> {
  const saved = await AsyncStorage.getItem(key);
  if (!saved) return null;
  try {
    const value: unknown = JSON.parse(saved);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as SeenAlerts)
      : null;
  } catch {
    return null;
  }
}

/** How to show a notification once allowed: on Android, the channel it goes in (null: default). */
type Ready = { channelId: string | null };

/**
 * Shows notifications while the app is open too, and asks for permission. Null if refused.
 * Expo Go on Android can't create channels (it throws), so there they use its default channel.
 */
async function prepare(): Promise<Ready | null> {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
  let channelId: string | null = null;
  if (Platform.OS === 'android') {
    try {
      await Notifications.setNotificationChannelAsync(ANDROID_CHANNEL, {
        name: 'Restock alerts',
        importance: Notifications.AndroidImportance.HIGH,
      });
      channelId = ANDROID_CHANNEL;
    } catch (error) {
      debug('no channel of our own:', String(error));
    }
  }
  const current = await Notifications.getPermissionsAsync();
  debug('permission', current.status, 'canAskAgain', current.canAskAgain);
  if (current.granted) return { channelId };
  if (!current.canAskAgain) return null;
  const asked = await Notifications.requestPermissionsAsync();
  debug('asked for permission:', asked.status);
  return asked.granted ? { channelId } : null;
}

// TEMPORARY (debugging on the emulator): remove before the PR.
function debug(...args: unknown[]) {
  if (__DEV__) console.log('[restock-alerts]', ...args);
}

/**
 * Watches for low stock while a staff member who can see restock alerts is signed in (admins
 * have no store of their own, so they aren't watched), and opens My store's Restock section when
 * one of these notifications is tapped. Mounted once, in the root layout.
 */
export function useRestockAlerts(): void {
  const router = useRouter();
  const { user, isAdmin, storeId, can } = useAuth();
  const userId = user?.id;
  // expo-notifications doesn't work in a browser (some calls throw), so the web app goes without.
  const supported = Platform.OS !== 'web';
  const watching =
    supported && !!userId && !isAdmin && storeId !== null && can(PERMISSIONS.viewRestock);

  useEffect(() => {
    debug('watching:', watching, { platform: Platform.OS, userId, isAdmin, storeId });
    if (!watching || !userId || storeId === null) return;
    const key = storageKey(userId, storeId);
    const controller = new AbortController();
    let checking = false;
    let allowed: Promise<Ready | null> | null = null;

    async function check() {
      const { signal } = controller;
      if (checking || signal.aborted) return;
      checking = true;
      try {
        allowed ??= prepare().catch((error) => {
          debug('prepare failed:', String(error));
          return null;
        });
        const ready = await allowed;
        if (!ready) {
          debug('not allowed to notify');
          return;
        }
        const result = await getRestockAlerts(storeId as number, { signal });
        if (!result.ok || signal.aborted) {
          debug('alerts call:', result.ok ? 'aborted' : result.error);
          return;
        }
        const seen = await loadSeen(key);
        if (signal.aborted) return;
        // The first check only remembers what's already low, so signing in doesn't set off a
        // burst of notifications; those products are on the Restock list already.
        const fresh = seen ? newAlerts(seen, result.data) : [];
        debug('checked:', result.data.length, 'low/out;', seen ? `${fresh.length} new` : 'first');
        for (const message of alertMessages(fresh)) {
          if (signal.aborted) return; // signed out or switched user meanwhile
          await Notifications.scheduleNotificationAsync({
            content: { ...message, data: { kind: RESTOCK_NOTIFICATION, userId } },
            trigger: ready.channelId ? { channelId: ready.channelId } : null,
          });
        }
        // Saved only once they're shown, so a failed notification is tried again next time.
        await AsyncStorage.setItem(key, JSON.stringify(toSeen(result.data)));
      } catch (error) {
        debug('check failed:', String(error));
        // Tried again at the next check.
      } finally {
        checking = false;
      }
    }

    check();
    const timer = setInterval(check, RESTOCK_CHECK_MS);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      // Ask about permission again: it may have been turned on in Settings meanwhile.
      allowed = null;
      check();
    });
    return () => {
      controller.abort();
      clearInterval(timer);
      subscription.remove();
    };
  }, [watching, userId, isAdmin, storeId]);

  // A tap on one of these notifications, while the app runs or one that opened it. Only the
  // signed-in user's own: on a shared phone, someone else's opens nothing.
  useEffect(() => {
    if (!supported) return;
    function open(response: Notifications.NotificationResponse | null) {
      const data = response?.notification.request.content.data;
      if (data?.kind !== RESTOCK_NOTIFICATION) return;
      Notifications.clearLastNotificationResponse();
      if (data.userId === userId) {
        router.push({ pathname: '/my-store', params: { section: 'restock' } });
      }
    }
    open(Notifications.getLastNotificationResponse());
    const subscription = Notifications.addNotificationResponseReceivedListener(open);
    return () => subscription.remove();
  }, [supported, router, userId]);
}
