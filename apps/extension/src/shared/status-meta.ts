import type { SubtitleStatus } from '@cinemaflow/shared';

export interface StatusMeta {
  label: string;
  dotClass: string;
  textClass: string;
}

export const SUBTITLE_STATUS_META: Record<SubtitleStatus, StatusMeta> = {
  ready: {
    label: 'Ready',
    dotClass: 'bg-zinc-400',
    textClass: 'text-zinc-300',
  },
  connecting: {
    label: 'Connecting',
    dotClass: 'bg-amber-400 animate-pulse',
    textClass: 'text-amber-300',
  },
  listening: {
    label: 'Listening',
    dotClass: 'bg-emerald-400 animate-pulse',
    textClass: 'text-emerald-300',
  },
  generating: {
    label: 'Generating subtitles',
    dotClass: 'bg-emerald-400',
    textClass: 'text-emerald-300',
  },
  no_speech: {
    label: 'No speech detected',
    dotClass: 'bg-zinc-400',
    textClass: 'text-zinc-300',
  },
  paused: {
    label: 'Paused',
    dotClass: 'bg-amber-400',
    textClass: 'text-amber-300',
  },
  reconnecting: {
    label: 'Reconnecting',
    dotClass: 'bg-amber-400 animate-pulse',
    textClass: 'text-amber-300',
  },
  api_limit_reached: {
    label: 'API limit reached',
    dotClass: 'bg-rose-400',
    textClass: 'text-rose-300',
  },
  backend_unavailable: {
    label: 'Backend unavailable',
    dotClass: 'bg-rose-400',
    textClass: 'text-rose-300',
  },
  error: {
    label: 'Error',
    dotClass: 'bg-rose-500',
    textClass: 'text-rose-300',
  },
};

