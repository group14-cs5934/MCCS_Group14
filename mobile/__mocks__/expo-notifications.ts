// Used automatically by every Jest test in place of the native notifications module. Permission
// is already granted and no notification has been tapped; a test checks what was scheduled, or
// answers differently, through these mocks (see __tests__/restock-alerts.test.tsx).

export const AndroidImportance = { HIGH: 4 };

export const setNotificationHandler = jest.fn();
export const setNotificationChannelAsync = jest.fn(async () => null);
export const getPermissionsAsync = jest.fn(async () => ({
  granted: true,
  canAskAgain: true,
  status: 'granted',
  expires: 'never',
}));
export const requestPermissionsAsync = jest.fn(async () => ({
  granted: true,
  canAskAgain: true,
  status: 'granted',
  expires: 'never',
}));
export const scheduleNotificationAsync = jest.fn(async () => 'notification-id');
export const getLastNotificationResponse = jest.fn(() => null);
export const clearLastNotificationResponse = jest.fn();
export const addNotificationResponseReceivedListener = jest.fn(() => ({ remove: jest.fn() }));
