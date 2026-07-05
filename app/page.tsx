"use client";

import { ChangeEvent, MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

type MarkerType = "count" | "key_pose" | "transition" | "difficult" | "section";

type Marker = {
  id: string;
  timestamp: number;
  label: string;
  type: MarkerType;
  createdAt: string;
};

type LoopRange = {
  start: number | null;
  end: number | null;
  enabled: boolean;
};

type ProjectState = {
  videoName: string | null;
  playbackRate: number;
  mirrored: boolean;
  markers: Marker[];
  loop: LoopRange;
  gestureEnabled: boolean;
};

type GestureStatus =
  | "Camera Off"
  | "Camera On"
  | "Gesture Sleeping"
  | "Palm Detected"
  | "Command Mode"
  | "Gesture Unavailable";

type SwipeSample = {
  x: number;
  at: number;
};

type KeyPostureFrame = {
  id: string;
  timestamp: number;
  imageUrl: string;
  label: string;
};

type PracticePoint = {
  id: string;
  timestamp: number;
  label: string;
  source: "marker" | "posture" | "eight";
};

type PostureSamplingMode = "smart" | "beat" | "interval";

type ExtractionRange = "preview" | "full";

type EightCountSection = {
  id: string;
  index: number;
  start: number;
  end: number;
  imageUrl: string;
};

type DetailAnnotation = {
  id: string;
  sectionIndex: number | null;
  timestamp: number;
  imageUrl: string;
  note: string;
  xRatio?: number;
  yRatio?: number;
  radiusRatio?: number;
  createdAt: string;
};

type PendingAnnotation = {
  timestamp: number;
  imageUrl: string;
  note: string;
  sectionIndex: number | null;
  xRatio: number;
  yRatio: number;
  radiusRatio: number;
};

type DetailSelectionPoint = {
  x: number;
  y: number;
};

type CapturedPostureCandidate = {
  timestamp: number;
  imageUrl: string;
  signature: number[];
};

type HandLandmarkerLike = {
  detectForVideo: (
    video: HTMLVideoElement,
    time: number
  ) => {
    landmarks?: Array<Array<{ x: number; y: number; z?: number }>>;
  };
  close?: () => void;
};

const STORAGE_KEY = "dance-practice-cockpit:v1";
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25];
const MARKER_TYPES: Array<{ value: MarkerType; label: string }> = [
  { value: "section", label: "Section" },
  { value: "count", label: "Count" },
  { value: "key_pose", label: "Key Pose" },
  { value: "transition", label: "Transition" },
  { value: "difficult", label: "Difficult" }
];

const DEFAULT_STATE: ProjectState = {
  videoName: null,
  playbackRate: 1,
  mirrored: false,
  markers: [],
  loop: {
    start: null,
    end: null,
    enabled: false
  },
  gestureEnabled: false
};

function formatTime(seconds: number | null | undefined) {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) {
    return "0:00";
  }

  const safeSeconds = Math.max(0, seconds);
  const minutes = Math.floor(safeSeconds / 60);
  const remainingSeconds = Math.floor(safeSeconds % 60);
  return `${minutes}:${remainingSeconds.toString().padStart(2, "0")}`;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function sortMarkers(markers: Marker[]) {
  return [...markers].sort((a, b) => a.timestamp - b.timestamp);
}

function markerDefaultLabel(type: MarkerType, count: number) {
  const fallback = MARKER_TYPES.find((markerType) => markerType.value === type)?.label ?? "Marker";
  return type === "section" ? `Section ${count}` : fallback;
}

function isEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable;
}

function loadProjectState(): ProjectState {
  if (typeof window === "undefined") {
    return DEFAULT_STATE;
  }

  const stored = window.localStorage.getItem(STORAGE_KEY);
  if (!stored) {
    return DEFAULT_STATE;
  }

  try {
    const parsed = JSON.parse(stored) as Partial<ProjectState>;
    return {
      videoName: parsed.videoName ?? null,
      playbackRate: SPEEDS.includes(parsed.playbackRate ?? 1) ? parsed.playbackRate ?? 1 : 1,
      mirrored: Boolean(parsed.mirrored),
      markers: Array.isArray(parsed.markers) ? sortMarkers(parsed.markers) : [],
      loop: {
        start: typeof parsed.loop?.start === "number" ? parsed.loop.start : null,
        end: typeof parsed.loop?.end === "number" ? parsed.loop.end : null,
        enabled: Boolean(parsed.loop?.enabled)
      },
      gestureEnabled: Boolean(parsed.gestureEnabled)
    };
  } catch {
    return DEFAULT_STATE;
  }
}

function makeMarkerId() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }

  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function percentile(values: number[], ratio: number) {
  if (values.length === 0) {
    return 0;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * ratio)));
  return sorted[index];
}

function makeIntervalTimestamps(end: number, interval: number) {
  const start = end > 0.4 ? 0.35 : 0;
  const timestamps: number[] = [];

  for (let timestamp = start; timestamp <= end + 0.01; timestamp += interval) {
    timestamps.push(Number(timestamp.toFixed(2)));
  }

  const last = timestamps[timestamps.length - 1];
  if (last === undefined || end - last > 0.35) {
    timestamps.push(Number(end.toFixed(2)));
  }

  return timestamps;
}

function getExtractionEnd(range: ExtractionRange, videoDuration: number) {
  return range === "full" ? videoDuration : Math.min(15, videoDuration);
}

function getAudioContextConstructor() {
  return window.AudioContext ?? (window as Window & typeof globalThis & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

async function buildWaveformPeaks(file: File, bucketCount = 180) {
  const AudioContextConstructor = getAudioContextConstructor();

  if (!AudioContextConstructor) {
    throw new Error("Audio waveform is not supported in this browser.");
  }

  const audioContext = new AudioContextConstructor();

  try {
    const audioBuffer = await audioContext.decodeAudioData(await file.arrayBuffer());
    const channelCount = Math.min(2, audioBuffer.numberOfChannels);
    const channels = Array.from({ length: channelCount }, (_, index) => audioBuffer.getChannelData(index));
    const bucketSize = Math.max(1, Math.floor(audioBuffer.length / bucketCount));
    const peaks: number[] = [];

    for (let bucket = 0; bucket < bucketCount; bucket += 1) {
      const start = bucket * bucketSize;
      const end = Math.min(audioBuffer.length, start + bucketSize);
      let peak = 0;

      for (let index = start; index < end; index += 1) {
        let sample = 0;
        for (const channel of channels) {
          sample += Math.abs(channel[index] ?? 0);
        }
        peak = Math.max(peak, sample / (channelCount || 1));
      }

      peaks.push(peak);
    }

    const maxPeak = Math.max(...peaks, 0.001);
    return peaks.map((peak) => peak / maxPeak);
  } finally {
    await audioContext.close();
  }
}

async function detectBeatTimestamps(file: File, end: number) {
  const AudioContextConstructor = getAudioContextConstructor();

  if (!AudioContextConstructor) {
    throw new Error("Audio analysis is not supported in this browser.");
  }

  const audioContext = new AudioContextConstructor();

  try {
    const audioBuffer = await audioContext.decodeAudioData(await file.arrayBuffer());
    const sampleRate = audioBuffer.sampleRate;
    const channelCount = Math.min(2, audioBuffer.numberOfChannels);
    const channels = Array.from({ length: channelCount }, (_, index) => audioBuffer.getChannelData(index));
    const maxSamples = Math.min(audioBuffer.length, Math.floor(end * sampleRate));
    const frameSize = 2048;
    const hopSize = 512;
    const energies: number[] = [];

    for (let offset = 0; offset + frameSize < maxSamples; offset += hopSize) {
      let sumSquares = 0;

      for (let index = 0; index < frameSize; index += 1) {
        let sample = 0;
        for (const channel of channels) {
          sample += channel[offset + index] ?? 0;
        }
        sample /= channelCount || 1;
        sumSquares += sample * sample;
      }

      energies.push(Math.sqrt(sumSquares / frameSize));
    }

    const scores = energies.map((energy, index) => {
      const previousEnergy = energies[index - 1] ?? energy;
      const neighborhood = energies.slice(Math.max(0, index - 12), index + 1);
      const localAverage = neighborhood.reduce((total, value) => total + value, 0) / Math.max(1, neighborhood.length);
      return Math.max(0, energy - previousEnergy) / (localAverage + 0.0001);
    });
    const threshold = Math.max(percentile(scores, 0.84), percentile(scores, 0.5) * 1.8, 0.08);
    const candidates: Array<{ time: number; score: number }> = [];
    let lastPickedTime = -Infinity;

    for (let index = 2; index < scores.length - 2; index += 1) {
      const score = scores[index];
      const isPeak = score > scores[index - 1] && score >= scores[index + 1] && score > scores[index - 2] && score >= scores[index + 2];
      const time = (index * hopSize) / sampleRate;

      if (isPeak && score >= threshold && time - lastPickedTime >= 0.38 && time >= 0.2 && time <= end) {
        candidates.push({ time: Number(time.toFixed(2)), score });
        lastPickedTime = time;
      }
    }

    const limitedCandidates =
      candidates.length > 24
        ? [...candidates]
            .sort((a, b) => b.score - a.score)
            .slice(0, 24)
            .sort((a, b) => a.time - b.time)
        : candidates;
    const timestamps = limitedCandidates.map((candidate) => candidate.time);

    if (timestamps.length < 4) {
      return makeIntervalTimestamps(end, 1);
    }

    return timestamps;
  } finally {
    await audioContext.close();
  }
}

function waitForVideoSeek(video: HTMLVideoElement, timestamp: number) {
  return new Promise<void>((resolve, reject) => {
    if (Math.abs(video.currentTime - timestamp) < 0.02) {
      video.currentTime = timestamp;
      window.requestAnimationFrame(() => resolve());
      return;
    }

    const cleanup = () => {
      video.removeEventListener("seeked", handleSeeked);
      video.removeEventListener("error", handleError);
      window.clearTimeout(timeout);
    };
    const handleSeeked = () => {
      cleanup();
      resolve();
    };
    const handleError = () => {
      cleanup();
      reject(new Error("Could not seek video while extracting key postures."));
    };
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error("Video seek timed out while extracting key postures."));
    }, 2500);

    video.addEventListener("seeked", handleSeeked, { once: true });
    video.addEventListener("error", handleError, { once: true });
    video.currentTime = timestamp;
  });
}

function captureVideoFrameData(video: HTMLVideoElement, mirrored: boolean): { imageUrl: string; signature: number[] } {
  const sourceWidth = video.videoWidth;
  const sourceHeight = video.videoHeight;

  if (!sourceWidth || !sourceHeight) {
    throw new Error("Video frame is not ready yet.");
  }

  const canvas = document.createElement("canvas");
  const targetWidth = Math.min(560, sourceWidth);
  const targetHeight = Math.round((targetWidth / sourceWidth) * sourceHeight);
  canvas.width = targetWidth;
  canvas.height = targetHeight;

  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Could not create canvas context.");
  }

  if (mirrored) {
    context.translate(targetWidth, 0);
    context.scale(-1, 1);
  }

  context.drawImage(video, 0, 0, targetWidth, targetHeight);

  const signatureCanvas = document.createElement("canvas");
  signatureCanvas.width = 32;
  signatureCanvas.height = 18;
  const signatureContext = signatureCanvas.getContext("2d", { willReadFrequently: true });
  if (!signatureContext) {
    throw new Error("Could not create visual signature context.");
  }

  signatureContext.drawImage(canvas, 0, 0, signatureCanvas.width, signatureCanvas.height);
  const pixels = signatureContext.getImageData(0, 0, signatureCanvas.width, signatureCanvas.height).data;
  const signature: number[] = [];

  for (let index = 0; index < pixels.length; index += 4) {
    signature.push((pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114) / 255);
  }

  return {
    imageUrl: canvas.toDataURL("image/jpeg", 0.82),
    signature
  };
}

function captureCircularDetail(video: HTMLVideoElement, xRatio: number, yRatio: number, radiusRatio: number, mirrored: boolean) {
  const sourceWidth = video.videoWidth;
  const sourceHeight = video.videoHeight;

  if (!sourceWidth || !sourceHeight) {
    throw new Error("Video frame is not ready yet.");
  }

  const sourceXRatio = mirrored ? 1 - xRatio : xRatio;
  const sourceRadius = Math.max(36, radiusRatio * sourceWidth);
  const sourceX = clamp(sourceXRatio * sourceWidth - sourceRadius, 0, sourceWidth - sourceRadius * 2);
  const sourceY = clamp(yRatio * sourceHeight - sourceRadius, 0, sourceHeight - sourceRadius * 2);
  const sourceSize = Math.min(sourceRadius * 2, sourceWidth - sourceX, sourceHeight - sourceY);
  const canvas = document.createElement("canvas");
  const size = 360;
  canvas.width = size;
  canvas.height = size;

  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Could not create detail canvas.");
  }

  context.save();
  context.beginPath();
  context.arc(size / 2, size / 2, size / 2 - 3, 0, Math.PI * 2);
  context.clip();
  context.drawImage(video, sourceX, sourceY, sourceSize, sourceSize, 0, 0, size, size);
  context.restore();

  context.lineWidth = 6;
  context.strokeStyle = "#74d3ae";
  context.beginPath();
  context.arc(size / 2, size / 2, size / 2 - 4, 0, Math.PI * 2);
  context.stroke();

  return canvas.toDataURL("image/jpeg", 0.86);
}

function vectorStats(previous: number[], current: number[], next: number[]) {
  let previousNorm = 0;
  let nextNorm = 0;
  let dot = 0;

  for (let index = 0; index < current.length; index += 1) {
    const incoming = current[index] - previous[index];
    const outgoing = next[index] - current[index];
    previousNorm += incoming * incoming;
    nextNorm += outgoing * outgoing;
    dot += incoming * outgoing;
  }

  const before = Math.sqrt(previousNorm / current.length);
  const after = Math.sqrt(nextNorm / current.length);
  const cosine = dot / (Math.sqrt(previousNorm) * Math.sqrt(nextNorm) + 0.000001);

  return { before, after, cosine };
}

function pickSmartPostures(candidates: CapturedPostureCandidate[]) {
  if (candidates.length <= 8) {
    return candidates;
  }

  const scored = candidates.map((candidate, index) => {
    if (index === 0 || index === candidates.length - 1) {
      return { ...candidate, score: 0 };
    }

    const stats = vectorStats(candidates[index - 1].signature, candidate.signature, candidates[index + 1].signature);
    const directionChange = Math.max(0, 1 - stats.cosine);
    const motionStrength = Math.min(stats.before, stats.after);
    const oneSidedAccent = Math.max(stats.before, stats.after) * 0.24;

    return {
      ...candidate,
      score: directionChange * motionStrength + oneSidedAccent
    };
  });
  const scores = scored.map((candidate) => candidate.score);
  const threshold = Math.max(percentile(scores, 0.62), 0.018);
  const localMaxima = scored.filter((candidate, index) => {
    if (index === 0 || index === scored.length - 1) {
      return false;
    }

    return candidate.score >= threshold && candidate.score >= scored[index - 1].score && candidate.score >= scored[index + 1].score;
  });
  const selected: typeof localMaxima = [];

  for (const candidate of localMaxima.sort((a, b) => b.score - a.score)) {
    const tooClose = selected.some((selectedCandidate) => Math.abs(selectedCandidate.timestamp - candidate.timestamp) < 0.65);
    if (!tooClose) {
      selected.push(candidate);
    }
  }

  if (selected.length < 4) {
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.min(10, scored.length))
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  return selected.sort((a, b) => a.timestamp - b.timestamp);
}

function buttonClass(active = false) {
  return [
    "min-h-12 rounded-md border px-4 py-3 text-sm font-semibold transition",
    "focus:outline-none focus:ring-2 focus:ring-studio-amber focus:ring-offset-2 focus:ring-offset-studio-floor",
    active
      ? "border-studio-amber bg-studio-amber text-studio-floor shadow-glow"
      : "border-studio-line bg-studio-rail text-studio-chalk hover:border-studio-muted hover:bg-[#303746]"
  ].join(" ");
}

export default function DancePracticeCockpit() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerFrameRef = useRef<HTMLDivElement | null>(null);
  const cameraRef = useRef<HTMLVideoElement | null>(null);
  const animationRef = useRef<number | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const landmarkerRef = useRef<HandLandmarkerLike | null>(null);
  const palmHoldStartRef = useRef<number | null>(null);
  const commandUntilRef = useRef(0);
  const cooldownUntilRef = useRef(0);
  const swipeSamplesRef = useRef<SwipeSample[]>([]);
  const objectUrlRef = useRef<string | null>(null);
  const videoFileRef = useRef<File | null>(null);
  const runGestureCommandRef = useRef<(command: "next" | "previous" | "play") => void>(() => undefined);
  const invertSwipeRef = useRef(false);
  const lastExtractedVideoUrlRef = useRef<string | null>(null);

  const [project, setProject] = useState<ProjectState>(DEFAULT_STATE);
  const [hasLoadedState, setHasLoadedState] = useState(false);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [selectedMarkerType, setSelectedMarkerType] = useState<MarkerType>("section");
  const [selectedMarkerIds, setSelectedMarkerIds] = useState<string[]>([]);
  const [gestureStatus, setGestureStatus] = useState<GestureStatus>("Camera Off");
  const [gestureError, setGestureError] = useState<string | null>(null);
  const [lastAction, setLastAction] = useState("None");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [invertSwipe, setInvertSwipe] = useState(false);
  const [keyPostures, setKeyPostures] = useState<KeyPostureFrame[]>([]);
  const [isExtractingPostures, setIsExtractingPostures] = useState(false);
  const [postureExtractError, setPostureExtractError] = useState<string | null>(null);
  const [postureSamplingMode, setPostureSamplingMode] = useState<PostureSamplingMode>("interval");
  const [postureInterval, setPostureInterval] = useState(3);
  const [extractionRange, setExtractionRange] = useState<ExtractionRange>("full");
  const [detectedBeatCount, setDetectedBeatCount] = useState(0);
  const [smartCandidateCount, setSmartCandidateCount] = useState(0);
  const [extractionProgress, setExtractionProgress] = useState<{ current: number; total: number } | null>(null);
  const [lastExtractionSeconds, setLastExtractionSeconds] = useState<number | null>(null);
  const [eightCountStart, setEightCountStart] = useState<number | null>(null);
  const [eightCountEnd, setEightCountEnd] = useState<number | null>(null);
  const [eightCountTapTimes, setEightCountTapTimes] = useState<number[]>([]);
  const [eightCountSections, setEightCountSections] = useState<EightCountSection[]>([]);
  const [isGeneratingEightCounts, setIsGeneratingEightCounts] = useState(false);
  const [eightCountProgress, setEightCountProgress] = useState<{ current: number; total: number } | null>(null);
  const [eightCountError, setEightCountError] = useState<string | null>(null);
  const [repeatEightCount, setRepeatEightCount] = useState(true);
  const [waveformPeaks, setWaveformPeaks] = useState<number[]>([]);
  const [isBuildingWaveform, setIsBuildingWaveform] = useState(false);
  const [waveformError, setWaveformError] = useState<string | null>(null);
  const [annotationMode, setAnnotationMode] = useState(false);
  const [detailPickerActive, setDetailPickerActive] = useState(false);
  const [annotations, setAnnotations] = useState<DetailAnnotation[]>([]);
  const [pendingAnnotation, setPendingAnnotation] = useState<PendingAnnotation | null>(null);
  const [expandedAnnotationSection, setExpandedAnnotationSection] = useState<number | null>(null);
  const [detailDragStart, setDetailDragStart] = useState<DetailSelectionPoint | null>(null);
  const [detailDragCurrent, setDetailDragCurrent] = useState<DetailSelectionPoint | null>(null);

  const sortedMarkers = useMemo(() => sortMarkers(project.markers), [project.markers]);
  const navigationPoints = useMemo<PracticePoint[]>(() => {
    const automaticPoints =
      eightCountSections.length > 0
        ? eightCountSections.map((section) => ({
            id: section.id,
            timestamp: section.start,
            label: `8-Count ${section.index}`,
            source: "eight" as const
          }))
        : keyPostures.map((posture) => ({
            id: posture.id,
            timestamp: posture.timestamp,
            label: posture.label,
            source: "posture" as const
          }));

    return [
      ...sortedMarkers.map((marker) => ({
        id: marker.id,
        timestamp: marker.timestamp,
        label: marker.label,
        source: "marker" as const
      })),
      ...automaticPoints
    ].sort((a, b) => a.timestamp - b.timestamp);
  }, [eightCountSections, keyPostures, sortedMarkers]);
  const activeMarker = useMemo(() => {
    return sortedMarkers.reduce<Marker | null>((active, marker) => {
      if (marker.timestamp <= currentTime + 0.2) {
        return marker;
      }

      return active;
    }, null);
  }, [currentTime, sortedMarkers]);
  const activeKeyPosture = useMemo(() => {
    return keyPostures.reduce<KeyPostureFrame | null>((active, posture) => {
      if (posture.timestamp <= currentTime + 0.2) {
        return posture;
      }

      return active;
    }, null);
  }, [currentTime, keyPostures]);
  const activeEightCount = useMemo(() => {
    return eightCountSections.find((section) => currentTime >= section.start && currentTime < section.end) ?? null;
  }, [currentTime, eightCountSections]);
  const sortedEightCountTapTimes = useMemo(() => [...eightCountTapTimes].sort((a, b) => a - b), [eightCountTapTimes]);

  const extractionEnd = useMemo(() => getExtractionEnd(extractionRange, duration), [duration, extractionRange]);
  const eightCountDuration = eightCountStart !== null && eightCountEnd !== null ? eightCountEnd - eightCountStart : null;
  const tappedEightCountDuration = useMemo(() => {
    if (sortedEightCountTapTimes.length < 2) {
      return null;
    }

    const intervals = sortedEightCountTapTimes.slice(1).map((timestamp, index) => timestamp - sortedEightCountTapTimes[index]);
    const validIntervals = intervals.filter((interval) => interval > 0.5);

    if (validIntervals.length === 0) {
      return null;
    }

    return validIntervals.reduce((total, interval) => total + interval, 0) / validIntervals.length;
  }, [sortedEightCountTapTimes]);
  const estimatedFrameCount = useMemo(() => {
    if (!duration || postureSamplingMode !== "interval") {
      return null;
    }

    return makeIntervalTimestamps(extractionEnd, Math.max(0.5, postureInterval)).length;
  }, [duration, extractionEnd, postureInterval, postureSamplingMode]);
  const estimatedEightCountSections = useMemo(() => {
    if (!duration || eightCountStart === null || eightCountDuration === null || eightCountDuration <= 0) {
      return null;
    }

    return Math.max(1, Math.ceil((duration - eightCountStart) / eightCountDuration));
  }, [duration, eightCountDuration, eightCountStart]);
  const visibleGridLines = useMemo(() => {
    if (!duration || eightCountStart === null || eightCountDuration === null || eightCountDuration <= 0) {
      return [];
    }

    const lines: Array<{ index: number; time: number; left: number }> = [];
    for (let index = 0; ; index += 1) {
      const time = eightCountStart + index * eightCountDuration;
      if (time > duration) {
        break;
      }
      if (time >= 0) {
        lines.push({ index: index + 1, time, left: (time / duration) * 100 });
      }
    }

    return lines;
  }, [duration, eightCountDuration, eightCountStart]);
  const activeSectionAnnotations = useMemo(() => {
    if (!activeEightCount) {
      return [];
    }

    return annotations.filter((annotation) => annotation.sectionIndex === activeEightCount.index);
  }, [activeEightCount, annotations]);
  const visibleTimedAnnotations = useMemo(() => {
    return activeSectionAnnotations.filter((annotation) => Math.abs(annotation.timestamp - currentTime) <= 2);
  }, [activeSectionAnnotations, currentTime]);
  const detailSelectionRect = useMemo(() => {
    if (!detailDragStart || !detailDragCurrent) {
      return null;
    }

    const left = Math.min(detailDragStart.x, detailDragCurrent.x);
    const top = Math.min(detailDragStart.y, detailDragCurrent.y);
    const width = Math.abs(detailDragCurrent.x - detailDragStart.x);
    const height = Math.abs(detailDragCurrent.y - detailDragStart.y);

    return { left, top, width, height };
  }, [detailDragCurrent, detailDragStart]);
  const annotationsBySection = useMemo(() => {
    return annotations.reduce<Record<number, DetailAnnotation[]>>((groups, annotation) => {
      if (annotation.sectionIndex === null) {
        return groups;
      }

      groups[annotation.sectionIndex] = [...(groups[annotation.sectionIndex] ?? []), annotation];
      return groups;
    }, {});
  }, [annotations]);

  const canUseLoop = project.loop.start !== null && project.loop.end !== null && project.loop.end > project.loop.start;

  const showFeedback = useCallback((message: string) => {
    setFeedback(message);
    window.setTimeout(() => {
      setFeedback((current) => (current === message ? null : current));
    }, 800);
  }, []);

  const updateProject = useCallback((updater: (current: ProjectState) => ProjectState) => {
    setProject((current) => updater(current));
  }, []);

  const togglePlayback = useCallback(async () => {
    const video = videoRef.current;
    if (!videoUrl || !video) {
      return;
    }

    if (video.paused) {
      await video.play();
      setIsPlaying(true);
      setLastAction("Playing");
      showFeedback("PLAYING");
    } else {
      video.pause();
      setIsPlaying(false);
      setLastAction("Paused");
      showFeedback("PAUSED");
    }
  }, [showFeedback, videoUrl]);

  const startDetailPicker = useCallback(() => {
    const video = videoRef.current;
    if (video && !video.paused) {
      video.pause();
      setIsPlaying(false);
    }

    setAnnotationMode(true);
    setDetailPickerActive(true);
    setDetailDragStart(null);
    setDetailDragCurrent(null);
    setLastAction("Detail picker");
  }, []);

  const handleDetailDragStart = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!detailPickerActive) {
        return;
      }

      const frame = playerFrameRef.current;
      if (!frame) {
        return;
      }

      const rect = frame.getBoundingClientRect();
      const xRatio = clamp((event.clientX - rect.left) / rect.width, 0, 1);
      const yRatio = clamp((event.clientY - rect.top) / rect.height, 0, 1);
      setDetailDragStart({ x: xRatio, y: yRatio });
      setDetailDragCurrent({ x: xRatio, y: yRatio });
    },
    [detailPickerActive]
  );

  const handleDetailDragMove = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!detailPickerActive || !detailDragStart) {
        return;
      }

      const frame = playerFrameRef.current;
      if (!frame) {
        return;
      }

      const rect = frame.getBoundingClientRect();
      setDetailDragCurrent({
        x: clamp((event.clientX - rect.left) / rect.width, 0, 1),
        y: clamp((event.clientY - rect.top) / rect.height, 0, 1)
      });
    },
    [detailDragStart, detailPickerActive]
  );

  const handleDetailDragEnd = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!detailPickerActive) {
        return;
      }

      const video = videoRef.current;
      const frame = playerFrameRef.current;
      if (!video || !frame) {
        return;
      }

      const rect = frame.getBoundingClientRect();
      const endPoint = {
        x: clamp((event.clientX - rect.left) / rect.width, 0, 1),
        y: clamp((event.clientY - rect.top) / rect.height, 0, 1)
      };
      const startPoint = detailDragStart ?? endPoint;
      const left = Math.min(startPoint.x, endPoint.x);
      const right = Math.max(startPoint.x, endPoint.x);
      const top = Math.min(startPoint.y, endPoint.y);
      const bottom = Math.max(startPoint.y, endPoint.y);
      const width = right - left;
      const height = bottom - top;
      const centerX = width < 0.015 ? endPoint.x : left + width / 2;
      const centerY = height < 0.015 ? endPoint.y : top + height / 2;
      const radiusRatio = clamp(Math.max(width, height) / 2, 0.055, 0.22);
      const imageUrl = captureCircularDetail(video, centerX, centerY, radiusRatio, project.mirrored);
      setPendingAnnotation({
        timestamp: video.currentTime,
        imageUrl,
        note: "",
        sectionIndex: activeEightCount?.index ?? null,
        xRatio: centerX,
        yRatio: centerY,
        radiusRatio
      });
      setDetailPickerActive(false);
      setDetailDragStart(null);
      setDetailDragCurrent(null);
    },
    [activeEightCount, detailDragStart, detailPickerActive, project.mirrored]
  );

  const savePendingAnnotation = useCallback(() => {
    if (!pendingAnnotation) {
      return;
    }

    const annotation: DetailAnnotation = {
      id: makeMarkerId(),
      sectionIndex: pendingAnnotation.sectionIndex,
      timestamp: pendingAnnotation.timestamp,
      imageUrl: pendingAnnotation.imageUrl,
      note: pendingAnnotation.note.trim() || "Detail note",
      xRatio: pendingAnnotation.xRatio,
      yRatio: pendingAnnotation.yRatio,
      radiusRatio: pendingAnnotation.radiusRatio,
      createdAt: new Date().toISOString()
    };
    setAnnotations((current) => [...current, annotation]);
    setExpandedAnnotationSection(annotation.sectionIndex);
    setPendingAnnotation(null);
    setAnnotationMode(true);
    setLastAction("Annotation saved");
    showFeedback("ANNOTATION SAVED");
  }, [pendingAnnotation, showFeedback]);

  const seekTo = useCallback(
    (time: number) => {
      const video = videoRef.current;
      if (!video) {
        return;
      }

      const nextTime = clamp(time, 0, duration || video.duration || 0);
      video.currentTime = nextTime;
      setCurrentTime(nextTime);
    },
    [duration]
  );

  const activateEightCountSection = useCallback(
    (section: EightCountSection, actionLabel = `8-count ${section.index}`) => {
      updateProject((current) => ({
        ...current,
        loop: {
          start: section.start,
          end: section.end,
          enabled: true
        }
      }));
      seekTo(section.start);
      setLastAction(actionLabel);
    },
    [seekTo, updateProject]
  );

  const jumpToMarker = useCallback(
    (marker: Marker, actionLabel?: string) => {
      seekTo(marker.timestamp);
      setLastAction(actionLabel ?? marker.label);
    },
    [seekTo]
  );

  const jumpToPreviousMarker = useCallback(() => {
    if (eightCountSections.length > 0) {
      const previous =
        [...eightCountSections].reverse().find((section) => section.start < currentTime - 0.35) ?? eightCountSections[0];
      activateEightCountSection(previous, "Previous 8-count");
      showFeedback("PREVIOUS SECTION");
      return;
    }

    if (navigationPoints.length === 0) {
      return;
    }

    const previous =
      [...navigationPoints].reverse().find((point) => point.timestamp < currentTime - 0.35) ?? navigationPoints[0];
    seekTo(previous.timestamp);
    setLastAction(`Previous ${previous.source}`);
    showFeedback("PREVIOUS SECTION");
  }, [activateEightCountSection, currentTime, eightCountSections, navigationPoints, seekTo, showFeedback]);

  const jumpToNextMarker = useCallback(() => {
    if (eightCountSections.length > 0) {
      const next =
        eightCountSections.find((section) => section.start > currentTime + 0.35) ?? eightCountSections[eightCountSections.length - 1];
      activateEightCountSection(next, "Next 8-count");
      showFeedback("NEXT SECTION");
      return;
    }

    if (navigationPoints.length === 0) {
      return;
    }

    const next = navigationPoints.find((point) => point.timestamp > currentTime + 0.35) ?? navigationPoints[navigationPoints.length - 1];
    seekTo(next.timestamp);
    setLastAction(`Next ${next.source}`);
    showFeedback("NEXT SECTION");
  }, [activateEightCountSection, currentTime, eightCountSections, navigationPoints, seekTo, showFeedback]);

  const addMarker = useCallback(() => {
    const type = selectedMarkerType;
    const countForType = project.markers.filter((marker) => marker.type === type).length + 1;
    const timestamp = videoRef.current?.currentTime ?? currentTime;
    const marker: Marker = {
      id: makeMarkerId(),
      timestamp,
      label: markerDefaultLabel(type, countForType),
      type,
      createdAt: new Date().toISOString()
    };

    updateProject((current) => ({
      ...current,
      markers: sortMarkers([...current.markers, marker])
    }));
    setSelectedMarkerIds([marker.id]);
    setLastAction("Marker added");
  }, [currentTime, project.markers, selectedMarkerType, updateProject]);

  const setLoopStart = useCallback(() => {
    const timestamp = videoRef.current?.currentTime ?? currentTime;
    updateProject((current) => ({
      ...current,
      loop: {
        ...current.loop,
        start: timestamp,
        enabled: current.loop.end !== null && current.loop.end > timestamp ? current.loop.enabled : false
      }
    }));
    setLastAction("Loop start set");
  }, [currentTime, updateProject]);

  const setLoopEnd = useCallback(() => {
    const timestamp = videoRef.current?.currentTime ?? currentTime;
    updateProject((current) => ({
      ...current,
      loop: {
        ...current.loop,
        end: timestamp,
        enabled: current.loop.start !== null && timestamp > current.loop.start ? current.loop.enabled : false
      }
    }));
    setLastAction("Loop end set");
  }, [currentTime, updateProject]);

  const toggleLoop = useCallback(() => {
    updateProject((current) => ({
      ...current,
      loop: {
        ...current.loop,
        enabled: current.loop.start !== null && current.loop.end !== null && current.loop.end > current.loop.start ? !current.loop.enabled : false
      }
    }));
    setLastAction("Loop toggled");
  }, [updateProject]);

  const runGestureCommand = useCallback(
    (command: "next" | "previous" | "play") => {
      if (command === "next") {
        jumpToNextMarker();
      }

      if (command === "previous") {
        jumpToPreviousMarker();
      }

      if (command === "play") {
        void togglePlayback();
      }

      commandUntilRef.current = 0;
      cooldownUntilRef.current = performance.now() + 1000;
      swipeSamplesRef.current = [];
      palmHoldStartRef.current = null;
    },
    [jumpToNextMarker, jumpToPreviousMarker, togglePlayback]
  );

  useEffect(() => {
    runGestureCommandRef.current = runGestureCommand;
  }, [runGestureCommand]);

  useEffect(() => {
    invertSwipeRef.current = invertSwipe;
  }, [invertSwipe]);

  useEffect(() => {
    setProject(loadProjectState());
    setHasLoadedState(true);
  }, []);

  useEffect(() => {
    if (!hasLoadedState) {
      return;
    }

    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(project));
  }, [hasLoadedState, project]);

  useEffect(() => {
    const video = videoRef.current;
    if (video) {
      video.playbackRate = project.playbackRate;
    }
  }, [project.playbackRate, videoUrl]);

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target)) {
        return;
      }

      if (event.code === "Space") {
        event.preventDefault();
        void togglePlayback();
      }

      if (event.key.toLowerCase() === "i") {
        setLoopStart();
      }

      if (event.key.toLowerCase() === "o") {
        setLoopEnd();
      }

      if (event.key.toLowerCase() === "l") {
        toggleLoop();
      }

      if (event.key.toLowerCase() === "m") {
        addMarker();
      }

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (event.shiftKey || eightCountSections.length > 0) {
          jumpToPreviousMarker();
        } else {
          seekTo(currentTime - 2);
        }
      }

      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (event.shiftKey || eightCountSections.length > 0) {
          jumpToNextMarker();
        } else {
          seekTo(currentTime + 2);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    addMarker,
    currentTime,
    eightCountSections.length,
    jumpToNextMarker,
    jumpToPreviousMarker,
    seekTo,
    setLoopEnd,
    setLoopStart,
    toggleLoop,
    togglePlayback
  ]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) {
      return;
    }

    const handleTimeUpdate = () => {
      const time = video.currentTime;
      setCurrentTime(time);

      if (project.loop.enabled && canUseLoop && project.loop.start !== null && project.loop.end !== null && time >= project.loop.end) {
        video.currentTime = project.loop.start;
        setCurrentTime(project.loop.start);
      }
    };
    const handleLoadedMetadata = () => {
      setDuration(video.duration || 0);
      video.playbackRate = project.playbackRate;
    };
    const handlePlay = () => setIsPlaying(true);
    const handlePause = () => setIsPlaying(false);

    video.addEventListener("timeupdate", handleTimeUpdate);
    video.addEventListener("loadedmetadata", handleLoadedMetadata);
    video.addEventListener("play", handlePlay);
    video.addEventListener("pause", handlePause);

    return () => {
      video.removeEventListener("timeupdate", handleTimeUpdate);
      video.removeEventListener("loadedmetadata", handleLoadedMetadata);
      video.removeEventListener("play", handlePlay);
      video.removeEventListener("pause", handlePause);
    };
  }, [canUseLoop, project.loop.enabled, project.loop.end, project.loop.start, project.playbackRate, videoUrl]);

  const isOpenPalm = useCallback((landmarks: Array<{ x: number; y: number }>) => {
    if (landmarks.length < 21) {
      return false;
    }

    const tips = [8, 12, 16, 20];
    const bases = [5, 9, 13, 17];
    const extendedFingers = tips.filter((tip, index) => landmarks[tip].y < landmarks[bases[index]].y - 0.035).length;
    const thumbOpen = Math.abs(landmarks[4].x - landmarks[2].x) > 0.065;
    return extendedFingers >= 3 && thumbOpen;
  }, []);

  const stopGestureControl = useCallback(() => {
    if (animationRef.current) {
      cancelAnimationFrame(animationRef.current);
      animationRef.current = null;
    }

    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    landmarkerRef.current?.close?.();
    landmarkerRef.current = null;
    palmHoldStartRef.current = null;
    commandUntilRef.current = 0;
    cooldownUntilRef.current = 0;
    swipeSamplesRef.current = [];
    setGestureStatus("Camera Off");
  }, []);

  const analyzeGestureFrame = useCallback(() => {
    const camera = cameraRef.current;
    const landmarker = landmarkerRef.current;
    const now = performance.now();

    if (!camera || !landmarker || camera.readyState < 2) {
      animationRef.current = requestAnimationFrame(analyzeGestureFrame);
      return;
    }

    const result = landmarker.detectForVideo(camera, now);
    const hand = result.landmarks?.[0];
    const inCooldown = now < cooldownUntilRef.current;
    const inCommandMode = now < commandUntilRef.current;

    if (!hand || inCooldown) {
      if (!inCommandMode) {
        setGestureStatus("Gesture Sleeping");
      }
      palmHoldStartRef.current = null;
      animationRef.current = requestAnimationFrame(analyzeGestureFrame);
      return;
    }

    const palmOpen = isOpenPalm(hand);
    const centerX = hand.reduce((total, point) => total + point.x, 0) / hand.length;

    if (inCommandMode) {
      setGestureStatus("Command Mode");
      swipeSamplesRef.current = [...swipeSamplesRef.current, { x: centerX, at: now }].filter((sample) => now - sample.at <= 500);

      const earliest = swipeSamplesRef.current[0];
      const delta = earliest ? centerX - earliest.x : 0;
      if (Math.abs(delta) >= 0.25) {
        const movingRight = delta > 0;
        const command = movingRight !== invertSwipeRef.current ? "next" : "previous";
        runGestureCommandRef.current(command);
        animationRef.current = requestAnimationFrame(analyzeGestureFrame);
        return;
      }

      if (palmOpen) {
        const heldSince = palmHoldStartRef.current ?? now;
        palmHoldStartRef.current = heldSince;
        if (now - heldSince > 450) {
          runGestureCommandRef.current("play");
          animationRef.current = requestAnimationFrame(analyzeGestureFrame);
          return;
        }
      } else {
        palmHoldStartRef.current = null;
      }
    } else if (palmOpen) {
      setGestureStatus("Palm Detected");
      const heldSince = palmHoldStartRef.current ?? now;
      palmHoldStartRef.current = heldSince;
      if (now - heldSince >= 800) {
        commandUntilRef.current = now + 2000;
        palmHoldStartRef.current = null;
        swipeSamplesRef.current = [{ x: centerX, at: now }];
        setGestureStatus("Command Mode");
        setLastAction("Command mode");
        showFeedback("COMMAND MODE");
      }
    } else {
      palmHoldStartRef.current = null;
      setGestureStatus("Gesture Sleeping");
    }

    animationRef.current = requestAnimationFrame(analyzeGestureFrame);
  }, [isOpenPalm, showFeedback]);

  const startGestureControl = useCallback(async () => {
    setGestureError(null);
    setGestureStatus("Camera On");

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          facingMode: "user"
        },
        audio: false
      });

      streamRef.current = stream;
      const camera = cameraRef.current;
      if (camera) {
        camera.srcObject = stream;
        await camera.play();
      }

      const vision = await import("@mediapipe/tasks-vision");
      const filesetResolver = await vision.FilesetResolver.forVisionTasks(
        "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
      );
      const handLandmarker = await vision.HandLandmarker.createFromOptions(filesetResolver, {
        baseOptions: {
          modelAssetPath:
            "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
          delegate: "GPU"
        },
        runningMode: "VIDEO",
        numHands: 1,
        minHandDetectionConfidence: 0.55,
        minHandPresenceConfidence: 0.55,
        minTrackingConfidence: 0.55
      });

      landmarkerRef.current = handLandmarker as HandLandmarkerLike;
      setGestureStatus("Gesture Sleeping");
      animationRef.current = requestAnimationFrame(analyzeGestureFrame);
    } catch (error) {
      stopGestureControl();
      setGestureStatus("Gesture Unavailable");
      setGestureError(error instanceof Error ? error.message : "Gesture setup failed.");
    }
  }, [analyzeGestureFrame, stopGestureControl]);

  useEffect(() => {
    if (!hasLoadedState) {
      return;
    }

    if (project.gestureEnabled) {
      void startGestureControl();
    } else {
      stopGestureControl();
    }

    return () => stopGestureControl();
  }, [hasLoadedState, project.gestureEnabled, startGestureControl, stopGestureControl]);

  const handleVideoUpload = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }

    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
    }

    const nextUrl = URL.createObjectURL(file);
    objectUrlRef.current = nextUrl;
    videoFileRef.current = file;
    setVideoUrl(nextUrl);
    setCurrentTime(0);
    setDuration(0);
    setIsPlaying(false);
    setKeyPostures([]);
    setPostureExtractError(null);
    setEightCountStart(null);
    setEightCountEnd(null);
    setEightCountTapTimes([]);
    setEightCountSections([]);
    setEightCountError(null);
    setEightCountProgress(null);
    setWaveformPeaks([]);
    setWaveformError(null);
    setAnnotations([]);
    setPendingAnnotation(null);
    setDetailPickerActive(false);
    setAnnotationMode(false);
    setExpandedAnnotationSection(null);
    lastExtractedVideoUrlRef.current = null;
    updateProject((current) => ({
      ...current,
      videoName: file.name
    }));

    setIsBuildingWaveform(true);
    void buildWaveformPeaks(file)
      .then((peaks) => {
        setWaveformPeaks(peaks);
      })
      .catch((error) => {
        setWaveformError(error instanceof Error ? error.message : "Could not build waveform.");
      })
      .finally(() => {
        setIsBuildingWaveform(false);
      });
  };

  const handleSeek = (event: ChangeEvent<HTMLInputElement>) => {
    seekTo(Number(event.target.value));
  };

  const updateMarker = (markerId: string, updates: Partial<Pick<Marker, "label" | "type">>) => {
    updateProject((current) => ({
      ...current,
      markers: sortMarkers(current.markers.map((marker) => (marker.id === markerId ? { ...marker, ...updates } : marker)))
    }));
  };

  const deleteMarker = (markerId: string) => {
    updateProject((current) => ({
      ...current,
      markers: current.markers.filter((marker) => marker.id !== markerId)
    }));
    setSelectedMarkerIds((current) => current.filter((id) => id !== markerId));
  };

  const toggleMarkerSelection = (markerId: string) => {
    setSelectedMarkerIds((current) => {
      if (current.includes(markerId)) {
        return current.filter((id) => id !== markerId);
      }

      return [...current, markerId].slice(-2);
    });
  };

  const createLoopFromSelectedMarkers = () => {
    const selected = selectedMarkerIds
      .map((id) => sortedMarkers.find((marker) => marker.id === id))
      .filter((marker): marker is Marker => Boolean(marker))
      .sort((a, b) => a.timestamp - b.timestamp);

    if (selected.length !== 2) {
      return;
    }

    updateProject((current) => ({
      ...current,
      loop: {
        start: selected[0].timestamp,
        end: selected[1].timestamp,
        enabled: selected[1].timestamp > selected[0].timestamp
      }
    }));
    setLastAction("Loop from markers");
  };

  const clearLoop = () => {
    updateProject((current) => ({
      ...current,
      loop: {
        start: null,
        end: null,
        enabled: false
      }
    }));
    setLastAction("Loop cleared");
  };

  const selectEightCountSection = useCallback(
    (section: EightCountSection) => {
      if (repeatEightCount) {
        activateEightCountSection(section);
        return;
      }

      updateProject((current) => ({
        ...current,
        loop: {
          start: section.start,
          end: section.end,
          enabled: false
        }
      }));
      seekTo(section.start);
      setLastAction(`8-count ${section.index}`);
    },
    [activateEightCountSection, repeatEightCount, seekTo, updateProject]
  );

  const applyEightCountTaps = useCallback((times: number[]) => {
    const sortedTimes = [...times].sort((a, b) => a - b);
    if (sortedTimes.length < 2) {
      return false;
    }

    const intervals = sortedTimes.slice(1).map((timestamp, index) => timestamp - sortedTimes[index]);
    const validIntervals = intervals.filter((interval) => interval > 0.5);
    if (validIntervals.length === 0) {
      return false;
    }

    const averageInterval = validIntervals.reduce((total, interval) => total + interval, 0) / validIntervals.length;
    setEightCountStart(sortedTimes[0]);
    setEightCountEnd(sortedTimes[0] + averageInterval);
    setEightCountSections([]);
    setEightCountError(null);
    return true;
  }, []);

  const addEightCountTap = useCallback(() => {
    const timestamp = videoRef.current?.currentTime ?? currentTime;
    setEightCountTapTimes((current) => {
      const next = [...current, timestamp].sort((a, b) => a - b);
      applyEightCountTaps(next);
      return next;
    });
    setLastAction("K tap marked");
  }, [applyEightCountTaps, currentTime]);

  const removeLastEightCountTap = () => {
    setEightCountTapTimes((current) => {
      const next = current.slice(0, -1);
      if (!applyEightCountTaps(next)) {
        setEightCountStart(null);
        setEightCountEnd(null);
        setEightCountSections([]);
      }
      return next;
    });
    setEightCountError(null);
  };

  useEffect(() => {
    const handleEightCountTapKey = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target)) {
        if (!(event.metaKey && event.key.toLowerCase() === "s")) {
          return;
        }
      }

      if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        addEightCountTap();
      }
    };

    window.addEventListener("keydown", handleEightCountTapKey);
    return () => window.removeEventListener("keydown", handleEightCountTapKey);
  }, [addEightCountTap]);

  useEffect(() => {
    const handleSaveAnnotationKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s" && pendingAnnotation) {
        event.preventDefault();
        savePendingAnnotation();
      }
    };

    window.addEventListener("keydown", handleSaveAnnotationKey);
    return () => window.removeEventListener("keydown", handleSaveAnnotationKey);
  }, [pendingAnnotation, savePendingAnnotation]);

  const markEightCountStart = () => {
    const timestamp = videoRef.current?.currentTime ?? currentTime;
    setEightCountStart(timestamp);
    setEightCountTapTimes([]);
    setEightCountSections([]);
    setEightCountError(null);
    setLastAction("8-count start marked");
  };

  const markEightCountEnd = () => {
    const timestamp = videoRef.current?.currentTime ?? currentTime;
    setEightCountEnd(timestamp);
    setEightCountTapTimes([]);
    setEightCountSections([]);
    setEightCountError(null);
    setLastAction("8-count end marked");
  };

  const adjustEightCountOffset = (delta: number) => {
    const safeDelta = eightCountStart !== null ? Math.max(delta, -eightCountStart) : delta;
    setEightCountStart((start) => (start === null ? start : Math.max(0, start + safeDelta)));
    setEightCountEnd((end) => (end === null ? end : Math.max(0, end + safeDelta)));
    setEightCountSections([]);
    setEightCountError(null);
  };

  const adjustEightCountLength = (delta: number) => {
    if (eightCountStart === null || eightCountEnd === null) {
      return;
    }

    setEightCountEnd(Math.max(eightCountStart + 1, eightCountEnd + delta));
    setEightCountSections([]);
    setEightCountError(null);
  };

  const generateEightCountSections = useCallback(async () => {
    const video = videoRef.current;
    if (!videoUrl || !video || !(duration || video.duration) || eightCountStart === null || eightCountEnd === null) {
      return;
    }

    const sectionDuration = eightCountEnd - eightCountStart;
    if (sectionDuration < 1) {
      setEightCountError("End 8 must be at least 1 second after Start 1.");
      return;
    }

    const videoDuration = duration || video.duration;
    const wasPaused = video.paused;
    const originalTime = video.currentTime;
    const originalPlaybackRate = video.playbackRate;
    const totalSections = Math.max(1, Math.ceil((videoDuration - eightCountStart) / sectionDuration));
    const sections: EightCountSection[] = [];

    setIsGeneratingEightCounts(true);
    setEightCountError(null);
    setEightCountSections([]);
    setEightCountProgress({ current: 0, total: totalSections });

    try {
      video.pause();
      setIsPlaying(false);

      for (let index = 0; index < totalSections; index += 1) {
        const start = eightCountStart + index * sectionDuration;
        const end = Math.min(start + sectionDuration, videoDuration);

        if (end - start < 0.5) {
          break;
        }

        await waitForVideoSeek(video, Math.min(start + 0.15, end));
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const capture = captureVideoFrameData(video, project.mirrored);
        sections.push({
          id: `${start}-${end}-${makeMarkerId()}`,
          index: index + 1,
          start,
          end,
          imageUrl: capture.imageUrl
        });
        setEightCountProgress({ current: sections.length, total: totalSections });
      }

      setEightCountSections(sections);
      await waitForVideoSeek(video, clamp(originalTime, 0, videoDuration));
      video.playbackRate = originalPlaybackRate;

      if (!wasPaused) {
        await video.play();
        setIsPlaying(true);
      }

      setLastAction("8-count sections generated");
      showFeedback("8-COUNTS");
    } catch (error) {
      setEightCountError(error instanceof Error ? error.message : "Could not generate 8-count sections.");
    } finally {
      setEightCountProgress(null);
      setIsGeneratingEightCounts(false);
    }
  }, [duration, eightCountEnd, eightCountStart, project.mirrored, showFeedback, videoUrl]);

  const extractKeyPostures = useCallback(async () => {
    const video = videoRef.current;
    if (!videoUrl || !video || !(duration || video.duration)) {
      return;
    }

    const wasPaused = video.paused;
    const originalTime = video.currentTime;
    const originalPlaybackRate = video.playbackRate;
    const extractEnd = getExtractionEnd(extractionRange, duration || video.duration);
    const interval = Math.max(0.5, postureInterval);
    const startedAt = performance.now();

    setIsExtractingPostures(true);
    setPostureExtractError(null);
    setKeyPostures([]);
    setDetectedBeatCount(0);
    setSmartCandidateCount(0);
    setExtractionProgress(null);
    setLastExtractionSeconds(null);

    try {
      let timestamps: number[];

      if ((postureSamplingMode === "beat" || postureSamplingMode === "smart") && videoFileRef.current) {
        try {
          timestamps = await detectBeatTimestamps(videoFileRef.current, extractEnd);
        } catch (error) {
          timestamps = makeIntervalTimestamps(extractEnd, 1);
          setPostureExtractError(
            `${error instanceof Error ? error.message : "Beat detection failed."} Falling back to 1s sampling.`
          );
        }
      } else {
        timestamps = makeIntervalTimestamps(extractEnd, interval);
      }

      setDetectedBeatCount(postureSamplingMode === "beat" || postureSamplingMode === "smart" ? timestamps.length : 0);
      setExtractionProgress({ current: 0, total: timestamps.length });
      video.pause();
      setIsPlaying(false);
      const candidates: CapturedPostureCandidate[] = [];

      for (const [index, timestamp] of timestamps.entries()) {
        await waitForVideoSeek(video, timestamp);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const capture = captureVideoFrameData(video, project.mirrored);
        candidates.push({
          timestamp,
          imageUrl: capture.imageUrl,
          signature: capture.signature
        });
        setExtractionProgress({ current: index + 1, total: timestamps.length });
      }

      const selectedCandidates = postureSamplingMode === "smart" ? pickSmartPostures(candidates) : candidates;
      setSmartCandidateCount(candidates.length);

      const frames: KeyPostureFrame[] = [];
      for (const candidate of selectedCandidates) {
        const frame: KeyPostureFrame = {
          id: `${candidate.timestamp}-${makeMarkerId()}`,
          timestamp: candidate.timestamp,
          imageUrl: candidate.imageUrl,
          label: `Posture ${frames.length + 1}`
        };
        frames.push(frame);
      }
      setKeyPostures(frames);

      await waitForVideoSeek(video, clamp(originalTime, 0, duration || video.duration || 0));
      video.playbackRate = originalPlaybackRate;

      if (!wasPaused) {
        await video.play();
        setIsPlaying(true);
      }

      setLastAction("Key postures extracted");
      setLastExtractionSeconds((performance.now() - startedAt) / 1000);
      showFeedback("KEY POSTURES");
    } catch (error) {
      setPostureExtractError(error instanceof Error ? error.message : "Could not extract key postures.");
    } finally {
      setExtractionProgress(null);
      setIsExtractingPostures(false);
    }
  }, [duration, extractionRange, postureInterval, postureSamplingMode, project.mirrored, showFeedback, videoUrl]);

  useEffect(() => {
    if (!videoUrl || duration <= 0 || lastExtractedVideoUrlRef.current === videoUrl) {
      return;
    }

    lastExtractedVideoUrlRef.current = videoUrl;
    const timer = window.setTimeout(() => {
      void extractKeyPostures();
    }, 250);

    return () => window.clearTimeout(timer);
  }, [duration, extractKeyPostures, videoUrl]);

  const timelineMarkers = sortedMarkers.filter((marker) => duration > 0 && marker.timestamp <= duration);

  return (
    <main className="min-h-screen px-4 py-5 text-studio-chalk sm:px-6 lg:px-8">
      <div className="mx-auto flex max-w-[1500px] flex-col gap-5">
        <header className="flex flex-col gap-3 border-b border-studio-line pb-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-sm font-semibold uppercase tracking-[0.24em] text-studio-amber">Local-first rehearsal room</p>
            <h1 className="mt-2 text-3xl font-bold tracking-normal text-studio-chalk sm:text-4xl">Dance Practice Cockpit</h1>
          </div>
          <div className="max-w-xl text-sm leading-6 text-studio-muted">
            Your video stays on your device in this MVP. Reloading preserves markers and settings, then asks you to re-upload the local file.
          </div>
        </header>

        <section className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_390px]">
          <div className="flex min-w-0 flex-col gap-4">
            <div ref={playerFrameRef} className="relative overflow-hidden rounded-md border border-studio-line bg-black shadow-glow">
              {videoUrl ? (
                <video
                  ref={videoRef}
                  className={`aspect-video h-auto w-full object-contain ${project.mirrored ? "scale-x-[-1]" : ""}`}
                  src={videoUrl}
                  playsInline
                  controls={false}
                />
              ) : (
                <div className="flex aspect-video min-h-[320px] flex-col items-center justify-center gap-5 bg-[#080a0d] p-8 text-center">
                  <div>
                    <h2 className="text-2xl font-bold text-studio-chalk">Upload a dance video</h2>
                    <p className="mt-2 max-w-lg text-sm leading-6 text-studio-muted">
                      Use an MP4, MOV, or WebM file from this device. No video data is uploaded.
                    </p>
                    {project.videoName ? (
                      <p className="mt-3 text-sm text-studio-amber">Saved project expects: {project.videoName}</p>
                    ) : null}
                  </div>
                  <label className={buttonClass(true)}>
                    Choose Video
                    <input className="sr-only" type="file" accept="video/mp4,video/quicktime,video/webm" onChange={handleVideoUpload} />
                  </label>
                </div>
	              )}

              {videoUrl ? (
                <div className="absolute left-3 right-3 top-3 z-30 flex items-center justify-between gap-2 rounded-md border border-studio-line bg-studio-floor/88 p-2 backdrop-blur">
                  <div className="flex items-center gap-2">
                    <button
                      className={`min-h-10 rounded-md border px-3 text-sm font-semibold ${
                        detailPickerActive
                          ? "border-studio-amber bg-studio-amber text-studio-floor"
                          : "border-studio-line bg-studio-rail text-studio-chalk hover:border-studio-muted"
                      }`}
                      onClick={startDetailPicker}
                    >
                      Detail
                    </button>
                    <button
                      className={`min-h-10 rounded-md border px-3 text-sm font-semibold ${
                        annotationMode
                          ? "border-studio-amber bg-studio-amber text-studio-floor"
                          : "border-studio-line bg-studio-rail text-studio-chalk hover:border-studio-muted"
                      }`}
                      onClick={() => setAnnotationMode((current) => !current)}
                    >
                      Notes
                    </button>
                  </div>
                  {detailPickerActive ? <div className="text-xs font-semibold text-studio-amber">Drag to select detail</div> : null}
                </div>
              ) : null}

              {videoUrl && detailPickerActive ? (
                <div
                  className="absolute inset-0 z-20 cursor-crosshair bg-studio-amber/10"
                  onMouseDown={handleDetailDragStart}
                  onMouseMove={handleDetailDragMove}
                  onMouseUp={handleDetailDragEnd}
                  role="button"
                  tabIndex={0}
                  aria-label="Pick detail region"
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      setDetailPickerActive(false);
                      setDetailDragStart(null);
                      setDetailDragCurrent(null);
                    }
                  }}
                >
                  {detailSelectionRect ? (
                    <div
                      className="pointer-events-none absolute border-2 border-studio-amber bg-studio-amber/15 shadow-glow"
                      style={{
                        left: `${detailSelectionRect.left * 100}%`,
                        top: `${detailSelectionRect.top * 100}%`,
                        width: `${Math.max(detailSelectionRect.width * 100, 1.5)}%`,
                        height: `${Math.max(detailSelectionRect.height * 100, 1.5)}%`
                      }}
                    />
                  ) : null}
                </div>
              ) : null}

              {annotationMode && !detailPickerActive && visibleTimedAnnotations.length > 0 ? (
                <>
                  <div className="pointer-events-none absolute left-4 top-16 z-10 flex max-w-[250px] flex-col gap-3">
                    {visibleTimedAnnotations.slice(0, 2).map((annotation) => (
                      <div key={annotation.id} className="rounded-md border border-studio-line bg-studio-floor/92 p-2 shadow-glow">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img className="h-28 w-full rounded-sm object-cover" src={annotation.imageUrl} alt={annotation.note} />
                        <div className="mt-2 text-sm font-semibold leading-5 text-studio-chalk">{annotation.note}</div>
                      </div>
                    ))}
                  </div>
                </>
              ) : null}

              {feedback ? (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/35">
                  <div className="rounded-md border border-studio-amber bg-studio-floor/92 px-8 py-6 text-center text-3xl font-black tracking-normal text-studio-amber shadow-glow sm:text-5xl">
                    {feedback}
                  </div>
                </div>
              ) : null}
            </div>

            <div className="rounded-md border border-studio-line bg-studio-wall p-4">
              <div className="flex flex-col gap-3">
                <div className="flex items-center gap-3">
                  <span className="w-14 text-sm tabular-nums text-studio-muted">{formatTime(currentTime)}</span>
                  <input
                    className="h-10 min-w-0 flex-1"
                    type="range"
                    min={0}
                    max={duration || 0}
                    step={0.01}
                    value={Math.min(currentTime, duration || 0)}
                    disabled={!videoUrl}
                    onChange={handleSeek}
                    aria-label="Seek video"
                  />
                  <span className="w-14 text-right text-sm tabular-nums text-studio-muted">{formatTime(duration)}</span>
                </div>

                <div className="relative h-5 rounded-sm bg-studio-floor">
                  {canUseLoop && duration > 0 && project.loop.start !== null && project.loop.end !== null ? (
                    <div
                      className={`absolute top-0 h-full rounded-sm ${project.loop.enabled ? "bg-studio-amber" : "bg-studio-line"}`}
                      style={{
                        left: `${(project.loop.start / duration) * 100}%`,
                        width: `${((project.loop.end - project.loop.start) / duration) * 100}%`
                      }}
                    />
                  ) : null}
                  {timelineMarkers.map((marker) => (
                    <button
                      key={marker.id}
                      className={`absolute top-0 h-full w-1 rounded-sm ${
                        activeMarker?.id === marker.id ? "bg-studio-coral" : "bg-studio-mint"
                      }`}
                      style={{ left: `${(marker.timestamp / duration) * 100}%` }}
                      onClick={() => jumpToMarker(marker)}
                      aria-label={`Jump to ${marker.label}`}
                    />
                  ))}
                </div>
              </div>
            </div>

            <section className="grid gap-4 rounded-md border border-studio-line bg-studio-wall p-4">
              <div className="grid gap-3 md:grid-cols-[auto_1fr]">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-2">
                  <button className={buttonClass(isPlaying)} disabled={!videoUrl} onClick={() => void togglePlayback()}>
                    {isPlaying ? "Pause" : "Play"}
                  </button>
                  <button
                    className={buttonClass(project.mirrored)}
                    onClick={() => updateProject((current) => ({ ...current, mirrored: !current.mirrored }))}
                  >
                    Mirror
                  </button>
                  <button className={buttonClass()} disabled={!videoUrl} onClick={jumpToPreviousMarker}>
                    Previous
                  </button>
                  <button className={buttonClass()} disabled={!videoUrl} onClick={jumpToNextMarker}>
                    Next
                  </button>
                  <label className={`${buttonClass(false)} flex cursor-pointer items-center justify-center text-center`}>
                    Upload
                    <input className="sr-only" type="file" accept="video/mp4,video/quicktime,video/webm" onChange={handleVideoUpload} />
                  </label>
                  <button
                    className={buttonClass(project.gestureEnabled)}
                    onClick={() => updateProject((current) => ({ ...current, gestureEnabled: !current.gestureEnabled }))}
                  >
                    Gesture
                  </button>
                </div>

                <div className="grid gap-4">
                  <div>
                    <div className="mb-2 text-sm font-semibold text-studio-muted">Speed</div>
                    <div className="grid grid-cols-5 gap-2">
                      {SPEEDS.map((speed) => (
                        <button
                          key={speed}
                          className={buttonClass(project.playbackRate === speed)}
                          onClick={() => updateProject((current) => ({ ...current, playbackRate: speed }))}
                        >
                          {speed}x
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-studio-muted">Loop</span>
                      <span className="text-sm tabular-nums text-studio-muted">
                        {project.loop.start !== null ? formatTime(project.loop.start) : "--"} to{" "}
                        {project.loop.end !== null ? formatTime(project.loop.end) : "--"}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                      <button className={buttonClass()} disabled={!videoUrl} onClick={setLoopStart}>
                        Set Start
                      </button>
                      <button className={buttonClass()} disabled={!videoUrl} onClick={setLoopEnd}>
                        Set End
                      </button>
                      <button className={buttonClass(project.loop.enabled)} disabled={!canUseLoop} onClick={toggleLoop}>
                        {project.loop.enabled ? "Loop On" : "Loop Off"}
                      </button>
                      <button className={buttonClass()} disabled={!canUseLoop} onClick={clearLoop}>
                        Clear
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              <div className="border-t border-studio-line pt-4">
                <div className="grid gap-3 sm:grid-cols-[160px_1fr_auto]">
                  <select
                    className="min-h-12 rounded-md border border-studio-line bg-studio-floor px-3 text-studio-chalk"
                    value={selectedMarkerType}
                    onChange={(event) => setSelectedMarkerType(event.target.value as MarkerType)}
                    aria-label="Marker type"
                  >
                    {MARKER_TYPES.map((markerType) => (
                      <option key={markerType.value} value={markerType.value}>
                        {markerType.label}
                      </option>
                    ))}
                  </select>
                  <button className={buttonClass()} disabled={!videoUrl} onClick={addMarker}>
                    Add Marker at {formatTime(currentTime)}
                  </button>
                  <button
                    className={buttonClass(selectedMarkerIds.length === 2)}
                    disabled={selectedMarkerIds.length !== 2}
                    onClick={createLoopFromSelectedMarkers}
                  >
                    Loop Selected
                  </button>
                </div>
              </div>
            </section>
          </div>

          <aside className="min-h-[520px] rounded-md border border-studio-line bg-studio-wall p-4 xl:sticky xl:top-5 xl:max-h-[calc(100vh-40px)] xl:overflow-auto">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-xl font-bold text-studio-chalk">Practice Panel</h2>
                <p className="mt-1 text-sm text-studio-muted">
                  {eightCountSections.length} 8-counts, {keyPostures.length} key postures, {sortedMarkers.length} markers
                </p>
              </div>
              <div className="rounded-md border border-studio-line bg-studio-floor px-3 py-2 text-sm tabular-nums text-studio-muted">
                {formatTime(currentTime)}
              </div>
            </div>

            <section className="mt-5 border-b border-studio-line pb-5">
              <div className="mb-3">
                <h3 className="text-sm font-bold uppercase tracking-[0.18em] text-studio-amber">8-Count Sections</h3>
                <p className="mt-1 text-xs leading-5 text-studio-muted">
                  Play the video and press K on each 8-count boundary. Two taps work; three taps make the grid steadier.
                </p>
              </div>

              <div className="grid grid-cols-[1fr_auto] gap-2">
                <button className={buttonClass(sortedEightCountTapTimes.length > 0)} disabled={!videoUrl} onClick={addEightCountTap}>
                  Mark K Boundary
                </button>
                <button className={buttonClass(false)} disabled={sortedEightCountTapTimes.length === 0} onClick={removeLastEightCountTap}>
                  Undo K
                </button>
              </div>

              <div className="mt-2 grid grid-cols-2 gap-2">
                <button className={buttonClass(eightCountStart !== null)} disabled={!videoUrl} onClick={markEightCountStart}>
                  Set Start
                </button>
                <button className={buttonClass(eightCountEnd !== null)} disabled={!videoUrl} onClick={markEightCountEnd}>
                  Set End
                </button>
              </div>

              <div className="mt-3 grid grid-cols-2 gap-2 text-xs leading-5 text-studio-muted">
                <div className="rounded-md border border-studio-line bg-studio-floor px-3 py-2">
                  K taps: {sortedEightCountTapTimes.length}
                </div>
                <div className="rounded-md border border-studio-line bg-studio-floor px-3 py-2">
                  Avg 8-count: {tappedEightCountDuration !== null ? `${tappedEightCountDuration.toFixed(2)}s` : "--"}
                </div>
                <div className="rounded-md border border-studio-line bg-studio-floor px-3 py-2">
                  Grid start: {eightCountStart !== null ? formatTime(eightCountStart) : "--"}
                </div>
                <div className="rounded-md border border-studio-line bg-studio-floor px-3 py-2">
                  Estimate: {estimatedEightCountSections ?? "--"} sections
                </div>
              </div>

              {sortedEightCountTapTimes.length > 0 ? (
                <div className="mt-3 flex flex-wrap gap-2">
                  {sortedEightCountTapTimes.map((timestamp, index) => (
                    <button
                      key={`${timestamp}-${index}`}
                      className="rounded-md border border-studio-line bg-studio-floor px-2 py-1 text-xs tabular-nums text-studio-muted hover:border-studio-muted"
                      onClick={() => seekTo(timestamp)}
                    >
                      K{index + 1} {formatTime(timestamp)}
                    </button>
                  ))}
                </div>
              ) : null}

              <div
                className="relative mt-3 h-24 overflow-hidden rounded-md border border-studio-line bg-studio-floor"
                onClick={(event) => {
                  if (!duration) {
                    return;
                  }

                  const rect = event.currentTarget.getBoundingClientRect();
                  seekTo(((event.clientX - rect.left) / rect.width) * duration);
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowLeft") {
                    event.preventDefault();
                    seekTo(currentTime - 1);
                  }

                  if (event.key === "ArrowRight") {
                    event.preventDefault();
                    seekTo(currentTime + 1);
                  }
                }}
                role="button"
                tabIndex={0}
                aria-label="Waveform grid"
              >
                {waveformPeaks.length > 0 ? (
                  <div className="absolute inset-x-2 top-2 flex h-16 items-center gap-px">
                    {waveformPeaks.map((peak, index) => (
                      <div
                        key={`${index}-${peak.toFixed(3)}`}
                        className="flex-1 rounded-sm bg-studio-muted/60"
                        style={{ height: `${Math.max(8, peak * 62)}px` }}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="flex h-full items-center justify-center text-xs text-studio-muted">
                    {isBuildingWaveform ? "Building waveform..." : "Waveform appears after upload"}
                  </div>
                )}

                {visibleGridLines.map((line) => (
                  <button
                    key={`${line.index}-${line.time}`}
                    className="absolute top-0 h-full w-px bg-studio-amber/80"
                    style={{ left: `${line.left}%` }}
                    onClick={(event) => {
                      event.stopPropagation();
                      seekTo(line.time);
                    }}
                    aria-label={`Jump to 8-count ${line.index}`}
                  >
                    <span className="absolute left-1 top-1 text-[10px] font-semibold text-studio-amber">{line.index}</span>
                  </button>
                ))}

                {sortedEightCountTapTimes.map((timestamp, index) =>
                  duration > 0 ? (
                    <button
                      key={`${timestamp}-${index}-tap`}
                      className="absolute top-0 h-full w-1 bg-studio-mint/80"
                      style={{ left: `${(timestamp / duration) * 100}%` }}
                      onClick={(event) => {
                        event.stopPropagation();
                        seekTo(timestamp);
                      }}
                      aria-label={`Jump to K tap ${index + 1}`}
                    />
                  ) : null
                )}

                {eightCountStart !== null && duration > 0 ? (
                  <div className="absolute top-0 h-full w-0.5 bg-studio-mint" style={{ left: `${(eightCountStart / duration) * 100}%` }} />
                ) : null}
                {eightCountEnd !== null && duration > 0 ? (
                  <div className="absolute top-0 h-full w-0.5 bg-studio-coral" style={{ left: `${(eightCountEnd / duration) * 100}%` }} />
                ) : null}
                {duration > 0 ? (
                  <div className="absolute top-0 h-full w-0.5 bg-white" style={{ left: `${(currentTime / duration) * 100}%` }} />
                ) : null}
              </div>

              {waveformError ? <p className="mt-2 text-xs leading-5 text-studio-coral">{waveformError}</p> : null}

              <div className="mt-3 grid grid-cols-2 gap-2">
                <button className={buttonClass(false)} disabled={eightCountStart === null || eightCountEnd === null} onClick={() => adjustEightCountOffset(-0.05)}>
                  Grid -0.05s
                </button>
                <button className={buttonClass(false)} disabled={eightCountStart === null || eightCountEnd === null} onClick={() => adjustEightCountOffset(0.05)}>
                  Grid +0.05s
                </button>
                <button className={buttonClass(false)} disabled={eightCountStart === null || eightCountEnd === null} onClick={() => adjustEightCountLength(-0.05)}>
                  Length -0.05s
                </button>
                <button className={buttonClass(false)} disabled={eightCountStart === null || eightCountEnd === null} onClick={() => adjustEightCountLength(0.05)}>
                  Length +0.05s
                </button>
              </div>

              <div className="mt-3 grid grid-cols-[1fr_auto] gap-2">
                <button
                  className={buttonClass(isGeneratingEightCounts)}
                  disabled={!videoUrl || isGeneratingEightCounts || eightCountStart === null || eightCountEnd === null || (eightCountDuration ?? 0) <= 0}
                  onClick={() => void generateEightCountSections()}
                >
                  {isGeneratingEightCounts
                    ? `Generating ${eightCountProgress ? `${eightCountProgress.current}/${eightCountProgress.total}` : "..."}`
                    : "Generate 8-Counts"}
                </button>
                <button
                  className={buttonClass(false)}
                  disabled={
                    eightCountStart === null &&
                    eightCountEnd === null &&
                    sortedEightCountTapTimes.length === 0 &&
                    eightCountSections.length === 0
                  }
                  onClick={() => {
                    setEightCountStart(null);
                    setEightCountEnd(null);
                    setEightCountTapTimes([]);
                    setEightCountSections([]);
                    setEightCountError(null);
                  }}
                >
                  Clear
                </button>
              </div>

              <label className="mt-3 flex items-center gap-2 text-sm text-studio-muted">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-studio-amber"
                  checked={repeatEightCount}
                  onChange={(event) => setRepeatEightCount(event.target.checked)}
                />
                Auto-loop selected section
              </label>

              {eightCountError ? <p className="mt-3 text-xs leading-5 text-studio-coral">{eightCountError}</p> : null}

              {eightCountSections.length > 0 ? (
                <div className="mt-4 grid grid-cols-2 gap-3">
	                  {eightCountSections.map((section) => {
	                    const active = activeEightCount?.id === section.id;
	                    const sectionAnnotations = annotationsBySection[section.index] ?? [];
	                    const expanded = expandedAnnotationSection === section.index;

	                    return (
	                      <div
	                        key={section.id}
	                        className={`overflow-hidden rounded-md border bg-studio-floor transition ${
	                          active ? "border-studio-coral shadow-glow" : "border-studio-line"
	                        }`}
	                      >
	                        <button className="w-full text-left hover:bg-studio-rail/35" onClick={() => {
                            selectEightCountSection(section);
                            setExpandedAnnotationSection((current) => (current === section.index ? null : section.index));
                          }}>
	                          {/* eslint-disable-next-line @next/next/no-img-element */}
	                          <img className="aspect-video w-full object-cover" src={section.imageUrl} alt={`8-count ${section.index}`} />
	                          <div className="px-2 py-2">
	                            <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-semibold text-studio-chalk">8-Count {section.index}</span>
                                {sectionAnnotations.length > 0 ? (
                                  <span className="rounded-sm bg-studio-amber px-1.5 py-0.5 text-[10px] font-bold text-studio-floor">
                                    {sectionAnnotations.length} note
                                  </span>
                                ) : null}
                              </div>
	                            <div className="mt-1 text-xs tabular-nums text-studio-muted">
	                              {formatTime(section.start)} to {formatTime(section.end)}
	                            </div>
	                          </div>
	                        </button>
                          {expanded && sectionAnnotations.length > 0 ? (
                            <div className="border-t border-studio-line p-2">
                              {sectionAnnotations.map((annotation) => (
                                <button
                                  key={annotation.id}
                                  className="mb-2 grid w-full grid-cols-[56px_1fr] gap-2 rounded-sm text-left last:mb-0 hover:bg-studio-rail/45"
                                  onClick={() => seekTo(annotation.timestamp)}
                                >
                                  {/* eslint-disable-next-line @next/next/no-img-element */}
                                  <img className="h-14 w-14 rounded-sm object-cover" src={annotation.imageUrl} alt={annotation.note} />
                                  <span className="min-w-0 text-xs leading-5 text-studio-muted">{annotation.note}</span>
                                </button>
                              ))}
                            </div>
                          ) : null}
	                      </div>
	                    );
	                  })}
                </div>
              ) : (
                <div className="mt-4 rounded-md border border-dashed border-studio-line p-4 text-sm leading-6 text-studio-muted">
                  Press K on 2-3 consecutive 8-count boundaries, then generate sections. Use grid controls for small timing adjustments.
                </div>
              )}
            </section>

            <section className="mt-5 border-b border-studio-line pb-5">
              <div className="mb-3 flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-bold uppercase tracking-[0.18em] text-studio-amber">Key Postures</h3>
                  <p className="mt-1 text-xs leading-5 text-studio-muted">
                    Use fixed intervals for fast coverage, or preview beat/smart experiments on shorter ranges.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <select
                    className="min-h-10 rounded-md border border-studio-line bg-studio-floor px-2 text-sm text-studio-chalk"
                    value={postureSamplingMode === "smart" ? "smart" : postureSamplingMode === "beat" ? "beat" : String(postureInterval)}
                    onChange={(event) => {
                      if (event.target.value === "smart") {
                        setPostureSamplingMode("smart");
                        return;
                      }

                      if (event.target.value === "beat") {
                        setPostureSamplingMode("beat");
                        return;
                      }

                      setPostureSamplingMode("interval");
                      setPostureInterval(Number(event.target.value));
                    }}
                    aria-label="Key posture sampling"
                  >
                    <option value={1}>Every 1s</option>
                    <option value={2}>Every 2s</option>
                    <option value={3}>Every 3s</option>
                    <option value={5}>Every 5s</option>
                    <option value="beat">Beat</option>
                    <option value="smart">Smart</option>
                  </select>
                  <select
                    className="min-h-10 rounded-md border border-studio-line bg-studio-floor px-2 text-sm text-studio-chalk"
                    value={extractionRange}
                    onChange={(event) => setExtractionRange(event.target.value as ExtractionRange)}
                    aria-label="Extraction range"
                  >
                    <option value="full">Full video</option>
                    <option value="preview">First 15s</option>
                  </select>
                </div>
              </div>

              <button className={buttonClass(isExtractingPostures)} disabled={!videoUrl || isExtractingPostures} onClick={() => void extractKeyPostures()}>
                {isExtractingPostures
                  ? `Extracting ${extractionProgress ? `${extractionProgress.current}/${extractionProgress.total}` : "..."}`
                  : `Extract ${extractionRange === "full" ? "Full Video" : "First 15s"}`}
              </button>
              <div className="mt-3 grid grid-cols-2 gap-2 text-xs leading-5 text-studio-muted">
                <div className="rounded-md border border-studio-line bg-studio-floor px-3 py-2">
                  Range: {formatTime(extractionEnd || 0)}
                </div>
                <div className="rounded-md border border-studio-line bg-studio-floor px-3 py-2">
                  Estimate: {estimatedFrameCount ?? "varies"} frames
                </div>
              </div>
              {lastExtractionSeconds !== null ? (
                <p className="mt-3 text-xs leading-5 text-studio-mint">
                  Last run: {keyPostures.length} frames in {lastExtractionSeconds.toFixed(1)}s.
                </p>
              ) : null}
              {smartCandidateCount > 0 && postureSamplingMode === "smart" ? (
                <p className="mt-3 text-xs leading-5 text-studio-mint">
                  Kept {keyPostures.length} pose landings from {smartCandidateCount} beat candidates.
                </p>
              ) : null}
              {detectedBeatCount > 0 && postureSamplingMode === "beat" ? (
                <p className="mt-3 text-xs leading-5 text-studio-mint">Detected {detectedBeatCount} beat-based capture points.</p>
              ) : null}

              {postureExtractError ? <p className="mt-3 text-xs leading-5 text-studio-coral">{postureExtractError}</p> : null}

              {keyPostures.length === 0 ? (
                <div className="mt-4 rounded-md border border-dashed border-studio-line p-4 text-sm leading-6 text-studio-muted">
                  Upload a video to generate posture thumbnails. For full-song review, Every 3s or Every 5s is the fastest baseline.
                </div>
              ) : (
                <div className="mt-4 grid grid-cols-2 gap-3">
                  {keyPostures.map((posture) => {
                    const active = activeKeyPosture?.id === posture.id;

                    return (
                      <button
                        key={posture.id}
                        className={`overflow-hidden rounded-md border bg-studio-floor text-left transition hover:border-studio-muted ${
                          active ? "border-studio-coral shadow-glow" : "border-studio-line"
                        }`}
                        onClick={() => {
                          seekTo(posture.timestamp);
                          setLastAction(posture.label);
                        }}
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img className="aspect-video w-full object-cover" src={posture.imageUrl} alt={`${posture.label} at ${formatTime(posture.timestamp)}`} />
                        <div className="flex items-center justify-between gap-2 px-2 py-2">
                          <span className="truncate text-xs font-semibold text-studio-chalk">{posture.label}</span>
                          <span className="text-xs tabular-nums text-studio-muted">{formatTime(posture.timestamp)}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="mt-5">
              <div>
                <h3 className="text-sm font-bold uppercase tracking-[0.18em] text-studio-muted">Manual Markers</h3>
                <p className="mt-1 text-xs leading-5 text-studio-muted">Optional fine-tuning for sections, transitions, and difficult counts.</p>
              </div>

            {sortedMarkers.length === 0 ? (
              <div className="mt-4 rounded-md border border-dashed border-studio-line p-6 text-sm leading-6 text-studio-muted">
                Add markers at section starts, transitions, key poses, or difficult counts. Select two markers to create a loop.
              </div>
            ) : (
              <div className="mt-5 flex flex-col gap-3">
                {sortedMarkers.map((marker) => {
                  const selected = selectedMarkerIds.includes(marker.id);
                  const active = activeMarker?.id === marker.id;

                  return (
                    <div
                      key={marker.id}
                      className={`rounded-md border p-3 ${
                        active
                          ? "border-studio-coral bg-[#2d1c1d]"
                          : selected
                            ? "border-studio-amber bg-[#2b2619]"
                            : "border-studio-line bg-studio-floor"
                      }`}
                    >
                      <div className="mb-3 flex items-center justify-between gap-2">
                        <button
                          className="rounded-md border border-studio-line px-3 py-2 text-sm font-semibold text-studio-chalk hover:border-studio-muted"
                          onClick={() => jumpToMarker(marker)}
                        >
                          {formatTime(marker.timestamp)}
                        </button>
                        <label className="flex items-center gap-2 text-sm text-studio-muted">
                          <input
                            type="checkbox"
                            checked={selected}
                            onChange={() => toggleMarkerSelection(marker.id)}
                            className="h-5 w-5 accent-studio-amber"
                          />
                          Select
                        </label>
                      </div>
                      <input
                        className="mb-2 min-h-11 w-full rounded-md border border-studio-line bg-studio-wall px-3 text-studio-chalk"
                        value={marker.label}
                        onChange={(event) => updateMarker(marker.id, { label: event.target.value })}
                        aria-label="Marker label"
                      />
                      <div className="grid grid-cols-[1fr_auto] gap-2">
                        <select
                          className="min-h-11 rounded-md border border-studio-line bg-studio-wall px-3 text-studio-chalk"
                          value={marker.type}
                          onChange={(event) => updateMarker(marker.id, { type: event.target.value as MarkerType })}
                          aria-label="Marker type"
                        >
                          {MARKER_TYPES.map((markerType) => (
                            <option key={markerType.value} value={markerType.value}>
                              {markerType.label}
                            </option>
                          ))}
                        </select>
                        <button
                          className="min-h-11 rounded-md border border-studio-line px-3 text-sm font-semibold text-studio-muted hover:border-studio-coral hover:text-studio-coral"
                          onClick={() => deleteMarker(marker.id)}
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            </section>
          </aside>
        </section>
      </div>

      {pendingAnnotation ? (
        <section className="fixed inset-0 z-40 flex items-center justify-center bg-black/55 px-4">
          <div className="w-[min(760px,calc(100vw-32px))] rounded-md border border-studio-line bg-studio-wall p-4 shadow-glow">
            <div className="grid gap-4 md:grid-cols-[260px_1fr]">
              <div>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img className="aspect-square w-full rounded-md border border-studio-line object-cover" src={pendingAnnotation.imageUrl} alt="Detail crop" />
                <div className="mt-2 text-xs tabular-nums text-studio-muted">
                  {pendingAnnotation.sectionIndex ? `8-Count ${pendingAnnotation.sectionIndex}` : formatTime(pendingAnnotation.timestamp)}
                </div>
              </div>
              <div className="flex min-w-0 flex-col gap-3">
                <div>
                  <h2 className="text-xl font-bold text-studio-chalk">Detail Annotation</h2>
                  <p className="mt-1 text-sm text-studio-muted">Write the correction or focus point for this section.</p>
                </div>
                <textarea
                  className="min-h-40 w-full resize-none rounded-md border border-studio-line bg-studio-floor p-3 text-studio-chalk focus:outline-none focus:ring-2 focus:ring-studio-amber"
                  value={pendingAnnotation.note}
                  onChange={(event) => setPendingAnnotation((current) => (current ? { ...current, note: event.target.value } : current))}
                  placeholder="Example: Keep the wrist rotating continuously"
                  autoFocus
                />
                <div className="grid grid-cols-2 gap-3">
                  <button className={buttonClass(true)} onClick={savePendingAnnotation}>
                    Save
                  </button>
                  <button className={buttonClass(false)} onClick={() => setPendingAnnotation(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {project.gestureEnabled ? (
        <section className="fixed bottom-4 right-4 z-20 w-[min(360px,calc(100vw-32px))] rounded-md border border-studio-line bg-studio-wall p-3 shadow-glow">
          <div className="grid grid-cols-[136px_1fr] gap-3">
            <video ref={cameraRef} className="aspect-video w-full scale-x-[-1] rounded-md bg-black object-cover" muted playsInline />
            <div className="min-w-0">
              <div className="text-sm font-bold text-studio-chalk">{gestureStatus}</div>
              <div className="mt-1 text-sm text-studio-muted">Last Action: {lastAction}</div>
              <label className="mt-3 flex items-center gap-2 text-sm text-studio-muted">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-studio-amber"
                  checked={invertSwipe}
                  onChange={(event) => setInvertSwipe(event.target.checked)}
                />
                Invert swipe
              </label>
            </div>
          </div>
          <p className="mt-3 text-xs leading-5 text-studio-muted">
            Gesture recognition runs locally in your browser. Webcam frames are not uploaded.
          </p>
          {gestureError ? <p className="mt-2 text-xs leading-5 text-studio-coral">{gestureError}</p> : null}
        </section>
      ) : null}
    </main>
  );
}
