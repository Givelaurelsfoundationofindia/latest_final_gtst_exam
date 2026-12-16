import React from 'react';
import {
  Modal,
  ScrollView,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { COLORS, RADII, SHADOWS } from '../../theme/tokens';

interface GTSTModalProps {
  visible: boolean;
  onRequestClose?: () => void;
  children: React.ReactNode;
  cardStyle?: StyleProp<ViewStyle>;
  maxWidth?: number;
}

export const GTSTModal: React.FC<GTSTModalProps> = ({
  visible,
  onRequestClose,
  children,
  cardStyle,
  maxWidth = 460,
}) => {
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      hardwareAccelerated
      presentationStyle="overFullScreen"
      onRequestClose={onRequestClose}
    >
      <View style={styles.overlay}>
        <View style={[styles.card, { maxWidth }, cardStyle]}>
          <ScrollView
            bounces={false}
            showsVerticalScrollIndicator={false}
            contentContainerStyle={styles.scrollContent}
          >
            {children}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: COLORS.overlay,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 18,
  },
  card: {
    width: '100%',
    maxHeight: '88%',
    backgroundColor: COLORS.white,
    borderRadius: RADII.lg,
    ...SHADOWS.lg,
    overflow: 'hidden',
  },
  scrollContent: {
    padding: 24,
  },
});

