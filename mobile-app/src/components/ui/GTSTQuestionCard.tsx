import React from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { COLORS, FONTS, RADII } from '../../theme/tokens';
import type { ActiveQuestion, DraftStatus } from '../../types';
import { GTSTButton } from './GTSTButton';
import { GTSTCard } from './GTSTCard';

const LETTERS = ['A', 'B', 'C', 'D'] as const;

interface GTSTQuestionCardProps {
  question: ActiveQuestion;
  currentOverallNumber: number;
  totalQuestions: number;
  completedCount: number;
  progressPercent: number;
  selectedIndex: number | null;
  answerDisabled: boolean;
  isAdvancing: boolean;
  submitting: boolean;
  isOnline: boolean;
  draftStatus: DraftStatus;
  noAnswerMessage: boolean;
  onSelectOption: (index: number) => void;
  onClearAnswer: () => void;
  onSkip: () => void;
  onNext: () => void;
}

const DRAFT_MESSAGES: Record<DraftStatus, string> = {
  idle: 'Choose one answer.',
  saving: 'Saving answer…',
  saved: 'Answer saved.',
  pending: 'Answer pending. Reconnect to save.',
  error: 'Answer could not be saved. Select again or retry Next.',
};

export const GTSTQuestionCard: React.FC<GTSTQuestionCardProps> = ({
  question,
  currentOverallNumber,
  totalQuestions,
  completedCount,
  progressPercent,
  selectedIndex,
  answerDisabled,
  isAdvancing,
  submitting,
  isOnline,
  draftStatus,
  noAnswerMessage,
  onSelectOption,
  onClearAnswer,
  onSkip,
  onNext,
}) => {
  const isLast = currentOverallNumber === totalQuestions;

  return (
    <GTSTCard style={styles.panel}>
      <View style={styles.metaRow}>
        <Text style={styles.qNumber}>
          Question {currentOverallNumber} of {totalQuestions}
        </Text>
        <Text style={styles.qMarks}>
          {question.marks} mark{question.marks === 1 ? '' : 's'}
        </Text>
      </View>

      <View style={styles.progressBox}>
        <View style={styles.progressTop}>
          <Text style={styles.progressText}>
            {completedCount} of {totalQuestions} completed
          </Text>
          <Text style={styles.progressPct}>{progressPercent}%</Text>
        </View>
        <View style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${progressPercent}%` }]} />
        </View>
      </View>

      {question.passage ? (() => {
        const lines = String(question.passage).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const textLines: string[] = [];
        const imageUrls: string[] = [];
        for (const line of lines) {
          if (/^https?:\/\/.+\.(png|jpe?g|webp|gif)(\?.*)?$/i.test(line) || (line.startsWith('http') && line.includes('/storage/v1/object/public/'))) {
            imageUrls.push(line);
          } else {
            textLines.push(line);
          }
        }
        return (
          <>
            {textLines.length > 0 ? (
              <View style={styles.passageBox}>
                <Text selectable={false} style={styles.passageText}>
                  {textLines.join(' ')}
                </Text>
              </View>
            ) : null}
            {imageUrls.map((uri, idx) => (
              <View key={idx} style={styles.diagramContainer}>
                <Image
                  source={{ uri }}
                  style={styles.diagramImage}
                  resizeMode="contain"
                />
              </View>
            ))}
          </>
        );
      })() : null}

      <Text selectable={false} style={styles.questionText}>
        {question.questionText}
      </Text>

      <View style={styles.optionList}>
        {question.options.map((optText, index) => {
          const selected = selectedIndex === index;
          return (
            <Pressable
              key={LETTERS[index]}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected, disabled: answerDisabled }}
              disabled={answerDisabled}
              onPress={() => onSelectOption(index)}
              style={[
                styles.optionCard,
                selected && styles.optionSelected,
                answerDisabled && styles.optionDisabled,
              ]}
            >
              <View style={[styles.radioOuter, selected && styles.radioOuterSelected]}>
                {selected ? <View style={styles.radioInner} /> : null}
              </View>
              <View style={[styles.optionLetter, selected && styles.optionLetterSelected]}>
                <Text style={[styles.optionLetterText, selected && styles.optionLetterTextSelected]}>
                  {LETTERS[index]}
                </Text>
              </View>
              <Text selectable={false} style={styles.optionText}>
                {optText}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <Text
        accessibilityLiveRegion="polite"
        style={[
          styles.draftStatus,
          draftStatus === 'saved' && styles.draftSaved,
          (draftStatus === 'pending' || draftStatus === 'error') && styles.draftError,
        ]}
      >
        {DRAFT_MESSAGES[draftStatus]}
      </Text>

      {noAnswerMessage ? (
        <View style={styles.unansweredBox}>
          <Text style={styles.unansweredText}>
            Choose an answer, or use Skip to leave this question unanswered.
          </Text>
        </View>
      ) : null}

      <View style={styles.actionsRow}>
        <GTSTButton
          title="Clear answer"
          variant="secondary"
          size="sm"
          disabled={answerDisabled || selectedIndex === null}
          onPress={onClearAnswer}
        />
        <View style={styles.actionsRight}>
          <GTSTButton
            title="Skip"
            variant="skip"
            size="md"
            disabled={isAdvancing || submitting || !isOnline || selectedIndex !== null}
            onPress={onSkip}
            style={styles.actionFlex}
          />
          <GTSTButton
            title={isAdvancing ? 'Saving…' : isLast ? 'Save & Submit' : 'Next'}
            variant="primary"
            size="md"
            disabled={isAdvancing || submitting || !isOnline}
            loading={isAdvancing}
            onPress={onNext}
            style={styles.actionFlex}
          />
        </View>
      </View>

      <Text style={styles.flowNote}>
        Answers lock when you continue. Questions advance automatically when their time expires.
      </Text>
    </GTSTCard>
  );
};

const styles = StyleSheet.create({
  panel: {
    padding: 18,
  },
  metaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  qNumber: {
    fontFamily: FONTS.bold,
    fontWeight: '700',
    fontSize: 15,
    color: COLORS.navy,
  },
  qMarks: {
    fontFamily: FONTS.medium,
    fontWeight: '600',
    fontSize: 12,
    color: COLORS.inkFaint,
  },
  progressBox: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 9,
    backgroundColor: COLORS.bg,
    marginBottom: 14,
  },
  progressTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  progressText: {
    fontSize: 11.5,
    fontWeight: '600',
    color: COLORS.inkMuted,
  },
  progressPct: {
    fontSize: 11.5,
    fontWeight: '700',
    color: COLORS.blue,
  },
  progressTrack: {
    height: 6,
    marginTop: 7,
    borderRadius: RADII.pill,
    backgroundColor: COLORS.border,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: RADII.pill,
    backgroundColor: COLORS.blue,
  },
  passageBox: {
    backgroundColor: COLORS.bg,
    borderLeftWidth: 3,
    borderLeftColor: COLORS.blue,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopRightRadius: RADII.md,
    borderBottomRightRadius: RADII.md,
    marginBottom: 12,
  },
  passageText: {
    fontSize: 13.5,
    color: COLORS.inkMuted,
    lineHeight: 21,
  },
  questionText: {
    fontFamily: FONTS.medium,
    fontSize: 17.5,
    lineHeight: 26,
    fontWeight: '600',
    color: COLORS.ink,
    marginBottom: 16,
  },
  optionList: {
    gap: 10,
    marginBottom: 12,
  },
  optionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    borderWidth: 1.5,
    borderColor: COLORS.border,
    borderRadius: RADII.base,
    paddingHorizontal: 13,
    paddingVertical: 13,
    backgroundColor: COLORS.white,
    minHeight: 50,
  },
  optionSelected: {
    borderColor: COLORS.blue,
    backgroundColor: COLORS.blueTint,
  },
  optionDisabled: {
    opacity: 0.7,
  },
  radioOuter: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1.5,
    borderColor: COLORS.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioOuterSelected: {
    borderColor: COLORS.blue,
  },
  radioInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: COLORS.blue,
  },
  optionLetter: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1.5,
    borderColor: COLORS.border,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: COLORS.white,
  },
  optionLetterSelected: {
    backgroundColor: COLORS.blue,
    borderColor: COLORS.blue,
  },
  optionLetterText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: COLORS.inkMuted,
  },
  optionLetterTextSelected: {
    color: COLORS.white,
  },
  optionText: {
    flex: 1,
    fontSize: 14.8,
    fontWeight: '500',
    color: COLORS.ink,
    lineHeight: 21,
  },
  draftStatus: {
    fontSize: 12.5,
    color: COLORS.inkMuted,
    marginTop: 4,
    minHeight: 18,
  },
  draftSaved: {
    color: COLORS.success,
  },
  draftError: {
    color: COLORS.danger,
  },
  unansweredBox: {
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: COLORS.blueTint,
    borderRadius: RADII.md,
  },
  unansweredText: {
    color: COLORS.navy,
    fontSize: 13.5,
  },
  actionsRow: {
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: COLORS.borderSoft,
    gap: 10,
  },
  actionsRight: {
    flexDirection: 'row',
    gap: 10,
  },
  actionFlex: {
    flex: 1,
  },
  flowNote: {
    marginTop: 12,
    fontSize: 12,
    lineHeight: 18,
    color: COLORS.inkMuted,
  },
  diagramContainer: {
    marginVertical: 10,
    alignItems: 'center',
    backgroundColor: '#ffffff',
    borderRadius: RADII.md,
    borderWidth: 1,
    borderColor: COLORS.slate200,
    padding: 6,
  },
  diagramImage: {
    width: '100%',
    height: 200,
  },
});

