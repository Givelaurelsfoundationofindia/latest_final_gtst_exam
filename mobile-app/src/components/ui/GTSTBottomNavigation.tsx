import React from 'react';
import { StyleSheet, View } from 'react-native';
import { COLORS } from '../../theme/tokens';
import { GTSTButton } from './GTSTButton';

interface GTSTBottomNavigationProps {
  onReview: () => void;
  onSubmit: () => void;
  reviewDisabled?: boolean;
  submitDisabled?: boolean;
}

export const GTSTBottomNavigation: React.FC<GTSTBottomNavigationProps> = ({
  onReview,
  onSubmit,
  reviewDisabled = false,
  submitDisabled = false,
}) => {
  return (
    <View style={styles.bar}>
      <GTSTButton
        title="Review the Exam"
        variant="secondary"
        size="md"
        disabled={reviewDisabled}
        onPress={onReview}
        style={styles.btn}
      />
      <GTSTButton
        title="Submit the Exam"
        variant="success"
        size="md"
        disabled={submitDisabled}
        onPress={onSubmit}
        style={styles.btn}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    gap: 10,
    backgroundColor: COLORS.white,
    borderWidth: 1,
    borderColor: COLORS.borderSoft,
    borderRadius: 12,
    padding: 10,
  },
  btn: {
    flex: 1,
  },
});

