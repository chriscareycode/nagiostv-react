import { useCallback } from 'react';
import { useAtom } from 'jotai';
import { LLMHistoryItem, activeLlmAtoms, historicalLlmAtoms } from '../atoms/llmAtom';

const MAX_HISTORY_ITEMS = 10;

export function useLlmHistory(historical = false) {
	const atoms = historical ? historicalLlmAtoms : activeLlmAtoms;
	const [history, setHistory] = useAtom(atoms.history);
	const [currentHistoryIndex, setCurrentHistoryIndex] = useAtom(atoms.index);
	const [llmResponse, setLlmResponse] = useAtom(atoms.response);
	const [lastResponseTime, setLastResponseTime] = useAtom(atoms.time);
	const [responseEmoji, setResponseEmoji] = useAtom(atoms.emoji);

	const showHistoryItem = useCallback((index: number, item: LLMHistoryItem) => {
		setCurrentHistoryIndex(index);
		setLlmResponse(item.content);
		setLastResponseTime(new Date(item.timestamp));
		setResponseEmoji(item.emoji);
	}, [
		setCurrentHistoryIndex,
		setLastResponseTime,
		setLlmResponse,
		setResponseEmoji,
	]);

	const addHistoryItem = useCallback((item: LLMHistoryItem) => {
		setHistory(previous => [...previous, item].slice(-MAX_HISTORY_ITEMS));
		showHistoryItem(Math.min(history.length, MAX_HISTORY_ITEMS - 1), item);
	}, [history.length, setHistory, showHistoryItem]);

	const navigateToPrevious = useCallback(() => {
		if (currentHistoryIndex <= 0) {
			return;
		}

		const newIndex = currentHistoryIndex - 1;
		showHistoryItem(newIndex, history[newIndex]);
	}, [currentHistoryIndex, history, showHistoryItem]);

	const navigateToNext = useCallback(() => {
		if (currentHistoryIndex >= history.length - 1) {
			return;
		}

		const newIndex = currentHistoryIndex + 1;
		showHistoryItem(newIndex, history[newIndex]);
	}, [currentHistoryIndex, history, showHistoryItem]);

	return {
		addHistoryItem,
		currentHistoryIndex,
		currentHistoryItem: history[currentHistoryIndex],
		history,
		lastResponseTime,
		llmResponse,
		navigateToNext,
		navigateToPrevious,
		responseEmoji,
	};
}
