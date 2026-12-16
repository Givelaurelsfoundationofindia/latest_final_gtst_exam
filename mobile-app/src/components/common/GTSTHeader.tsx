import React from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBranding } from '../../context/BrandingContext';
import { useAuth } from '../../context/AuthContext';
import { COLORS, FONTS, RADII } from '../../theme/tokens';

interface GTSTHeaderProps {
  onProfilePress?: () => void;
  showLogout?: boolean;
}

export const GTSTHeader: React.FC<GTSTHeaderProps> = ({
  onProfilePress,
  showLogout = true,
}) => {
  const { examName, logoSource } = useBranding();
  const { student, logout } = useAuth();
  const insets = useSafeAreaInsets();

  const separatorIndex = examName.indexOf(' · ');
  const orgLine = separatorIndex === -1 ? examName : examName.slice(0, separatorIndex);
  const subLine = separatorIndex === -1 ? null : examName.slice(separatorIndex + 3);

  return (
    <View style={[styles.header, { paddingTop: Math.max(insets.top, 10) + 6 }]}>
      <View style={styles.row}>
        <View style={styles.logoWrap}>
          <Image source={logoSource} style={styles.logo} resizeMode="contain" />
        </View>
        <View style={styles.brandText}>
          <Text style={styles.org} numberOfLines={2}>
            {orgLine}
          </Text>
          {subLine ? (
            <Text style={styles.sub} numberOfLines={1}>
              {subLine}
            </Text>
          ) : null}
        </View>
        <View style={styles.right}>
          {student && onProfilePress ? (
            <Pressable
              onPress={onProfilePress}
              style={styles.profileBtn}
              accessibilityLabel="Student profile"
            >
              <Text style={styles.profileBtnText}>Profile</Text>
            </Pressable>
          ) : null}
          {student && showLogout ? (
            <Pressable
              onPress={logout}
              style={styles.logoutBtn}
              accessibilityLabel="Logout"
            >
              <Text style={styles.logoutText}>Logout</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  header: {
    backgroundColor: COLORS.navy,
    paddingHorizontal: 14,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(255,255,255,0.08)',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  logoWrap: {
    backgroundColor: COLORS.white,
    borderRadius: RADII.md,
    paddingHorizontal: 8,
    paddingVertical: 5,
    height: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  logo: {
    width: 34,
    height: 34,
  },
  brandText: {
    flex: 1,
    minWidth: 0,
  },
  org: {
    fontFamily: FONTS.bold,
    fontWeight: '800',
    fontSize: 15,
    color: '#f8fbff',
    letterSpacing: 0.2,
  },
  sub: {
    fontSize: 10.5,
    color: COLORS.headerSubLight,
    fontWeight: '600',
    marginTop: 1,
  },
  right: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  profileBtn: {
    backgroundColor: 'rgba(255,255,255,0.12)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.22)',
    borderRadius: RADII.sm,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  profileBtnText: {
    color: COLORS.white,
    fontSize: 11.5,
    fontWeight: '700',
  },
  logoutBtn: {
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.25)',
    borderRadius: RADII.sm,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  logoutText: {
    color: COLORS.white,
    fontSize: 11.5,
    fontWeight: '700',
  },
});

