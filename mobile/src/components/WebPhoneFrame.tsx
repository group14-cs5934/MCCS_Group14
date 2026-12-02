import type { ReactNode } from 'react';
import { Platform, StyleSheet, useWindowDimensions, View } from 'react-native';

import { colors, shadows, sizes, spacing } from '@/theme';

/**
 * Every screen is laid out for a phone, so on a wide web browser (a laptop) the app is shown in a
 * phone-sized frame centered on the page instead of stretched across it. The native app and
 * phone browsers get the app full screen, unchanged.
 */
export function WebPhoneFrame({ children }: { children: ReactNode }) {
  const { width } = useWindowDimensions();

  if (Platform.OS !== 'web' || width < sizes.phoneFrameBreakpoint) {
    return <>{children}</>;
  }

  return (
    <View style={styles.backdrop}>
      <View style={styles.phone}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
    backgroundColor: colors.webBackdrop,
  },
  // The bezel is drawn inside the frame's size, so add it on to keep the screen phone-sized.
  phone: {
    width: sizes.phoneFrameWidth + 2 * sizes.phoneBezel,
    height: '100%',
    maxHeight: sizes.phoneFrameHeight + 2 * sizes.phoneBezel,
    borderWidth: sizes.phoneBezel,
    borderColor: colors.phoneBezel,
    borderRadius: sizes.phoneFrameRadius,
    overflow: 'hidden',
    backgroundColor: colors.background,
    ...shadows.raised,
  },
});
