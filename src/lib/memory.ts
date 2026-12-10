export type WomanNote = {
  id: string;
  name: string;
  details: string;
};

export type MemoryProfile = {
  name: string;
  age: string;
  location: string;
  faith: string;
  career: string;
  pets: string;
  notes: string;
  women: WomanNote[];
};

export const EMPTY_MEMORY: MemoryProfile = {
  name: "",
  age: "",
  location: "",
  faith: "",
  career: "",
  pets: "",
  notes: "",
  women: [],
};

export function memoryIsEmpty(memory: MemoryProfile): boolean {
  return (
    !memory.name &&
    !memory.age &&
    !memory.location &&
    !memory.faith &&
    !memory.career &&
    !memory.pets &&
    !memory.notes &&
    memory.women.length === 0
  );
}

export function memoryForPrompt(memory: MemoryProfile): string {
  if (memoryIsEmpty(memory)) {
    return "No saved facts yet. Learn only from what he volunteers. Never invent a name, a woman, a pet, or a backstory.";
  }
  return JSON.stringify({
    name: memory.name,
    age: memory.age,
    location: memory.location,
    faith: memory.faith,
    career: memory.career,
    pets: memory.pets,
    notes: memory.notes,
    women: memory.women.map((woman) => ({ name: woman.name, details: woman.details })),
  });
}

function clip(value: string, max: number): string {
  return value.trim().slice(0, max);
}

export function mergeMemory(
  base: MemoryProfile,
  patch: Partial<MemoryProfile> | null | undefined,
): MemoryProfile {
  if (!patch) return base;
  const next: MemoryProfile = {
    ...base,
    women: base.women.map((woman) => ({ ...woman })),
  };
  const fields = ["name", "age", "location", "faith", "career", "pets", "notes"] as const;
  for (const field of fields) {
    const value = patch[field];
    if (typeof value === "string" && value.trim()) {
      next[field] = clip(value, field === "notes" ? 500 : 160);
    }
  }
  if (Array.isArray(patch.women)) {
    for (const woman of patch.women) {
      if (!woman || typeof woman.name !== "string" || !woman.name.trim()) continue;
      const name = clip(woman.name, 80);
      const details = typeof woman.details === "string" ? clip(woman.details, 400) : "";
      const index = next.women.findIndex((item) => item.name.toLowerCase() === name.toLowerCase());
      if (index >= 0) {
        if (details) next.women[index] = { ...next.women[index], name, details };
      } else if (next.women.length < 12) {
        const id =
          typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `w-${next.women.length}-${name.length}`;
        next.women.push({ id, name, details });
      }
    }
  }
  return next;
}
