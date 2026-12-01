import { atom } from 'jotai';

export interface HostHowManyState {
	howManyHosts: number;
	howManyHostUp: number;
	howManyHostDown: number;
	howManyHostUnreachable: number;
	howManyHostPending: number;
	howManyHostAcked: number;
	howManyHostScheduled: number;
	howManyHostFlapping: number;
	howManyHostSoft: number;
	howManyHostNotificationsDisabled: number;
}

export interface ServiceHowManyState {
	howManyServices: number;
	howManyServiceOk: number;
	howManyServiceWarning: number;
	howManyServiceUnknown: number;
	howManyServiceCritical: number;
	howManyServicePending: number;
	howManyServiceAcked: number;
	howManyServiceScheduled: number;
	howManyServiceFlapping: number;
	howManyServiceSoft: number;
	howManyServiceNotificationsDisabled: number;
}

export type LLMHistoryColor = 'green' | 'yellow' | 'orange' | 'red' | 'gray';

export interface LLMHistoryItem {
	content: string;
	timestamp: number; // Unix timestamp
	emoji: string;
	model: string; // The LLM model used for this response
	coverage?: string; // Historical input coverage shown alongside the summary
	responseDurationMs?: number; // How long the LLM response took to generate
	color: LLMHistoryColor;
	shortResponse: string; // Short response for Doomguy speech balloon
	thinkingContent?: string; // Chain of thought reasoning from thinking models
}

// History state
export const llmHistoryAtom = atom<LLMHistoryItem[]>([]);
export const llmCurrentHistoryIndexAtom = atom<number>(-1);

// UI state (persisted through unmounts)
export const llmBalloonPoppedAtom = atom<boolean>(false); // Track if speech balloon has been popped/dismissed
export const llmIsLoadingAtom = atom<boolean>(false);
export const llmResponseAtom = atom<string>('');
export const llmErrorAtom = atom<string>('');
export const llmLastResponseTimeAtom = atom<Date | null>(null);
export const llmResponseEmojiAtom = atom<string>('✅');

// Independent state keeps historical summaries out of the active-issue balloon.
export const historicalLlmAtoms = {
	history: atom<LLMHistoryItem[]>([]),
	index: atom(-1),
	response: atom(''),
	time: atom<Date | null>(null),
	emoji: atom('✅'),
	loading: atom(false),
	error: atom(''),
	signature: atom<string | null>(null),
};
export const activeLlmAtoms = {
	history: llmHistoryAtom,
	index: llmCurrentHistoryIndexAtom,
	response: llmResponseAtom,
	time: llmLastResponseTimeAtom,
	emoji: llmResponseEmojiAtom,
	loading: llmIsLoadingAtom,
	error: llmErrorAtom,
	signature: atom<string | null>(null),
};
