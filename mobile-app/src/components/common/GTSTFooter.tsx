import React from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBranding } from '../../context/BrandingContext';
import { COLORS } from '../../theme/tokens';
import { CONTACT_NUMBERS, OFFICIAL_SITE_LABEL, OFFICIAL_SITE_URL } from '../../utils/constants';

interface GTSTFooterProps {
  secureMode?: boolean;
}

/**
 * Mirrors src/components/common/Footer.jsx.
 * In secureMode (during live exam), links/phone numbers are rendered as plain text so
 * tapping them cannot switch apps and trigger a proctoring focus-loss violation.
 */
export const GTSTFooter: React.FC<GTSTFooterProps> = ({ secureMode = false }) => {
  const { examName } = useBranding();
  const insets = useSafeAreaInsets();

  const openUrl = () => {
    if (!secureMode) void Linking.openURL(OFFICIAL_SITE_URL).catch(() => {});
  };

  const dial = (tel: string) => {
    if (!secureMode) void Linking.openURL(`tel:${tel}`).catch(() => {});
  };

  return (
    <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 10) }]}>
      <View style={styles.helpRow}>
        <Text style={styles.helpLabel}>📞 Need help?</Text>
        <View style={styles.numbers}>
          {CONTACT_NUMBERS.map(({ label, tel }, idx) => (
            <React.Fragment key={tel}>
              {idx > 0 ? <Text style={styles.sep}>·</Text> : null}
              {secureMode ? (
                <Text style={styles.linkText}>{label}</Text>
              ) : (
                <Pressable onPress={() => dial(tel)} hitSlop={6}>
                  <Text style={styles.linkText}>{label}</Text>
                </Pressable>
              )}
            </React.Fragment>
          ))}
        </View>
      </View>

      <View style={styles.bottomRow}>
        {secureMode ? (
          <Text style={styles.siteText}>{OFFICIAL_SITE_LABEL}</Text>
        ) : (
          <Pressable onPress={openUrl} hitSlop={6}>
            <Text style={styles.siteText}>{OFFICIAL_SITE_LABEL}</Text>
          </Pressable>
        )}
        <Text style={styles.copyText} numberOfLines={2}>
          © {new Date().getFullYear()} · {examName}
        </Text>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  footer: {
    backgroundColor: COLORS.navy2,
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 6,
  },
  helpRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 6,
  },
  helpLabel: {
    color: COLORS.white,
    fontWeight: '700',
    fontSize: 12,
  },
  numbers: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  sep: {
    color: 'rgba(255,255,255,0.35)',
    fontSize: 12,
  },
  linkText: {
    color: COLORS.footerLink,
    fontWeight: '600',
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  bottomRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 6,
  },
  siteText: {
    color: COLORS.footerLink,
    fontWeight: '600',
    fontSize: 11.5,
  },
  copyText: {
    color: COLORS.footerText,
    fontSize: 11,
    flexShrink: 1,
    textAlign: 'right',
  },
});

