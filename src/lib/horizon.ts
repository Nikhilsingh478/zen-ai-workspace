import { useEffect, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import {
  scheduleHorizonTaskNotification,
  cancelHorizonTaskNotification,
  syncAllHorizonTaskNotifications,
} from "@/lib/native-notifications";

// ─── Types ────────────────────────────────────────────────────────────────────

export type Priority = "low" | "medium" | "high";

export type HorizonTask = {
  id: string;
  title: string;
  description: string | null;
  taskDate: string;
  taskTime: string;
  priority: Priority;
  completed: boolean;
  notificationEnabled: boolean;
  createdAt: string;
};

export type HorizonTaskInput = {
  title: string;
  description?: string | null;
  taskDate: string;
  taskTime: string;
  priority: Priority;
  notificationEnabled: boolean;
};

type Row = {
  id: string;
  title: string;
  description: string | null;
  task_date: string;
  task_time: string;
  priority: string;
  completed: boolean;
  notification_enabled: boolean;
  created_at: string;
};

type State = {
  tasks: HorizonTask[];
  loaded: boolean;
};

// ─── External store ───────────────────────────────────────────────────────────

const listeners = new Set<() => void>();
let state: State = { tasks: [], loaded: false };
let booted = false;
let _realtimeChannel: ReturnType<typeof supabase.channel> | null = null;
let _realtimeMounted = true;
let _realtimeTimer: ReturnType<typeof setTimeout> | null = null;

function emit() {
  listeners.forEach((fn) => fn());
}
function setState(next: Partial<State>) {
  state = { ...state, ...next };
  emit();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function getSnapshot(): State {
  return state;
}

function rowToTask(row: Row): HorizonTask {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    taskDate: (row.task_date ?? "").trim().split("T")[0],
    taskTime: (row.task_time ?? "").trim(),
    priority: (row.priority as Priority) ?? "medium",
    completed: row.completed ?? false,
    notificationEnabled: row.notification_enabled ?? false,
    createdAt: row.created_at,
  };
}

async function refetch() {
  const { data, error } = await supabase
    .from("horizon_tasks")
    .select("*")
    .order("task_date", { ascending: true })
    .order("task_time", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) throw error;
  setState({ tasks: (data as Row[]).map(rowToTask), loaded: true });
}

function setupRealtime(): void {
  // Mark as mounted immediately — teardown checks this before the timer fires
  _realtimeMounted = true;

  // Cancel any pending setup from a previous rapid unmount
  if (_realtimeTimer) {
    clearTimeout(_realtimeTimer);
    _realtimeTimer = null;
  }

  // 150ms debounce — if component unmounts before this fires, teardown cancels it
  _realtimeTimer = setTimeout(() => {
    if (!_realtimeMounted) return;
    // Guard against duplicate channels across hot-reloads
    if (_realtimeChannel) return;

    _realtimeChannel = supabase
      .channel("horizon_tasks_realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "horizon_tasks" },
        () => {
          if (!_realtimeMounted) return;
          refetch().catch(console.error);
        },
      )
      .subscribe();
  }, 150);
}

function teardownRealtime(): void {
  _realtimeMounted = false;

  if (_realtimeTimer) {
    clearTimeout(_realtimeTimer);
    _realtimeTimer = null;
  }

  if (_realtimeChannel) {
    supabase.removeChannel(_realtimeChannel).catch(() => null);
    _realtimeChannel = null;
  }
}

export async function ensureBooted() {
  if (booted) return;
  booted = true;
  try {
    await refetch();
    setupRealtime();
    // Recovery reconciliation: ensure pending alarms match active tasks
    if (state.tasks.length > 0) {
      syncAllHorizonTaskNotifications(state.tasks).catch((e) =>
        console.warn("[horizon] startup notification sync:", e),
      );
    }
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    // PGRST205 = table doesn't exist yet — silent fallback, no toast
    if (code !== "PGRST205") {
      console.error("[horizon] load error", err);
      toast.error("Failed to load Horizon tasks");
    } else {
      console.debug("[horizon] table not set up yet — run HORIZON_SETUP.sql");
    }
    setState({ loaded: true });
  }
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useHorizon() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    ensureBooted();
    // Fresh fetch to guarantee latest tasks from database
    refetch().catch(console.error);

    const onTasksChanged = () => {
      refetch().catch(console.error);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refetch().catch(console.error);
      }
    };

    window.addEventListener("horizon:tasks-changed", onTasksChanged);
    window.addEventListener("focus", onTasksChanged);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.removeEventListener("horizon:tasks-changed", onTasksChanged);
      window.removeEventListener("focus", onTasksChanged);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const add = async (input: HorizonTaskInput): Promise<boolean> => {
    try {
      const { data, error } = await supabase
        .from("horizon_tasks")
        .insert({
          title: input.title.trim(),
          description: input.description?.trim() || null,
          task_date: input.taskDate,
          task_time: input.taskTime,
          priority: input.priority,
          notification_enabled: input.notificationEnabled,
        })
        .select("*")
        .single();
      if (error) throw error;
      const task = rowToTask(data as Row);
      setState({ tasks: [...state.tasks, task].sort(sortTasks) });
      toast.success("Task added", { duration: 1500 });

      // Immediate native Android scheduling (primary path)
      if (task.notificationEnabled && !task.completed) {
        scheduleHorizonTaskNotification(task).catch((e) =>
          console.error("[horizon] Failed to schedule notification:", e),
        );
      }

      return true;
    } catch (err) {
      console.error("[horizon] add error", err);
      toast.error("Failed to add task");
      return false;
    }
  };

  const update = async (id: string, input: HorizonTaskInput): Promise<boolean> => {
    const prev = state.tasks;
    try {
      const { data, error } = await supabase
        .from("horizon_tasks")
        .update({
          title: input.title.trim(),
          description: input.description?.trim() || null,
          task_date: input.taskDate,
          task_time: input.taskTime,
          priority: input.priority,
          notification_enabled: input.notificationEnabled,
        })
        .eq("id", id)
        .select("*")
        .single();
      if (error) throw error;
      const updated = rowToTask(data as Row);
      setState({
        tasks: prev.map((t) => (t.id === id ? updated : t)).sort(sortTasks),
      });
      toast.success("Task updated", { duration: 1500 });

      // Immediate cancel previous schedule & reschedule if enabled
      cancelHorizonTaskNotification(id)
        .then(() => {
          if (updated.notificationEnabled && !updated.completed) {
            return scheduleHorizonTaskNotification(updated);
          }
        })
        .catch((e) => console.error("[horizon] Failed to update notification schedule:", e));

      return true;
    } catch (err) {
      console.error("[horizon] update error", err);
      toast.error("Failed to update task");
      setState({ tasks: prev });
      return false;
    }
  };

  const toggle = async (id: string) => {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return;
    const next = !task.completed;
    const updatedTask: HorizonTask = { ...task, completed: next };

    setState({
      tasks: state.tasks.map((t) => (t.id === id ? updatedTask : t)),
    });

    // If completing task -> cancel pending notification
    // If un-completing task -> reschedule if notificationEnabled
    if (next) {
      cancelHorizonTaskNotification(id).catch(console.error);
    } else if (task.notificationEnabled) {
      scheduleHorizonTaskNotification(updatedTask).catch(console.error);
    }

    try {
      const { error } = await supabase
        .from("horizon_tasks")
        .update({ completed: next })
        .eq("id", id);
      if (error) throw error;
    } catch (err) {
      console.error("[horizon] toggle error", err);
      toast.error("Failed to update task");
      setState({
        tasks: state.tasks.map((t) => (t.id === id ? { ...t, completed: task.completed } : t)),
      });
      // Revert notification status on database error
      if (next && task.notificationEnabled) {
        scheduleHorizonTaskNotification(task).catch(console.error);
      } else if (!next) {
        cancelHorizonTaskNotification(id).catch(console.error);
      }
    }
  };

  const remove = async (id: string) => {
    const prev = state.tasks;
    setState({ tasks: state.tasks.filter((t) => t.id !== id) });

    // Cancel pending notification immediately
    cancelHorizonTaskNotification(id).catch(console.error);

    try {
      const { error } = await supabase.from("horizon_tasks").delete().eq("id", id);
      if (error) throw error;
      toast.success("Task deleted", { duration: 1500 });
    } catch (err) {
      console.error("[horizon] remove error", err);
      toast.error("Failed to delete task");
      setState({ tasks: prev });
      // Restore notification if deletion failed
      const existing = prev.find((t) => t.id === id);
      if (existing && existing.notificationEnabled && !existing.completed) {
        scheduleHorizonTaskNotification(existing).catch(console.error);
      }
    }
  };

  const tasksForDate = (dateStr: string): HorizonTask[] => {
    const cleanDate = (dateStr ?? "").trim().split("T")[0];
    return snap.tasks
      .filter((t) => (t.taskDate ?? "").trim().split("T")[0] === cleanDate)
      .sort(sortTasks);
  };

  const datesWithTasks = new Set(
    snap.tasks
      .map((t) => (t.taskDate ?? "").trim().split("T")[0])
      .filter(Boolean),
  );

  return {
    tasks: snap.tasks,
    loaded: snap.loaded,
    add,
    update,
    toggle,
    remove,
    tasksForDate,
    datesWithTasks,
  };
}

// ─── Module-level accessor for non-React callers (e.g. JARVIS) ───────────────

export function getHorizonTasks(): HorizonTask[] {
  return state.tasks;
}

// ─── Batch insert tasks (callable outside React hooks, e.g. Timeline) ────────

export async function addTasksBatch(inputs: HorizonTaskInput[]): Promise<number> {
  if (inputs.length === 0) return 0;
  try {
    await ensureBooted();
    const rows = inputs.map((input) => ({
      title: input.title.trim(),
      description: input.description?.trim() || null,
      task_date: input.taskDate,
      task_time: input.taskTime,
      priority: input.priority,
      notification_enabled: input.notificationEnabled,
    }));
    const { data, error } = await supabase
      .from("horizon_tasks")
      .insert(rows)
      .select("*");
    if (error) throw error;
    const newTasks = (data as Row[]).map(rowToTask);
    setState({ tasks: [...state.tasks, ...newTasks].sort(sortTasks) });

    // Schedule native reminders for newly added batch tasks
    for (const task of newTasks) {
      if (task.notificationEnabled && !task.completed) {
        scheduleHorizonTaskNotification(task).catch(console.error);
      }
    }

    return newTasks.length;
  } catch (err) {
    console.error("[horizon] addTasksBatch error", err);
    return 0;
  }
}

// ─── JARVIS batch task creator (Promise.allSettled — one failure never aborts others) ─

export async function addJarvisTasksBatch(
  tasks: Array<{
    title: string;
    taskDate: string;
    taskTime: string;
    priority: "low" | "medium" | "high";
    description?: string;
  }>,
): Promise<{ created: number; failed: number }> {
  let created = 0;
  let failed = 0;

  const results = await Promise.allSettled(
    tasks.map((task) =>
      addTaskDirect({
        title: task.title,
        taskDate: task.taskDate,
        taskTime: task.taskTime,
        priority: task.priority,
        description: task.description ?? null,
        notificationEnabled: true,
      }),
    ),
  );

  for (const result of results) {
    if (result.status === "fulfilled" && result.value !== null) {
      created++;
    } else {
      failed++;
      if (result.status === "rejected") {
        console.error("[Horizon] JARVIS batch task failed:", result.reason);
      }
    }
  }

  return { created, failed };
}

export async function addTaskDirect(task: {
  title: string;
  taskDate: string;
  taskTime: string;
  priority: "low" | "medium" | "high";
  description: string | null;
  notificationEnabled?: boolean;
}): Promise<HorizonTask | null> {
  try {
    const { data, error } = await supabase
      .from("horizon_tasks")
      .insert({
        title: task.title,
        task_date: task.taskDate,
        task_time: task.taskTime,
        priority: task.priority,
        description: task.description,
        completed: false,
        notification_enabled: task.notificationEnabled ?? false,
      })
      .select()
      .single();

    if (error) {
      console.error("[Horizon] addTaskDirect failed:", error.message);
      return null; // explicit null — caller must handle this
    }

    if (!data) {
      console.error("[Horizon] addTaskDirect: no data returned after insert");
      return null;
    }

    const createdTask = rowToTask(data as Row);

    // Patch in-memory store so Horizon page updates immediately (deduped against realtime)
    setState({
      tasks: state.tasks.some((t) => t.id === createdTask.id)
        ? state.tasks
        : [...state.tasks, createdTask].sort(sortTasks),
    });

    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("horizon:tasks-changed"));
    }

    // Schedule native reminder immediately
    if (createdTask.notificationEnabled && !createdTask.completed) {
      scheduleHorizonTaskNotification(createdTask).catch(console.error);
    }

    return createdTask;
  } catch (err) {
    console.error("[Horizon] addTaskDirect unexpected error:", err);
    return null;
  }
}

// ─── Delete all Timeline-generated tasks for a month ─────────────────────────
// Only deletes tasks whose description starts with [timeline:${monthKey}:
// Never touches manual or JARVIS-created tasks.

export async function deleteTasksByMonthKey(monthKey: string): Promise<number> {
  const prefix = `[timeline:${monthKey}:`;
  const toDelete = state.tasks.filter((t) => t.description?.startsWith(prefix));
  if (!toDelete.length) return 0;

  const ids = toDelete.map((t) => t.id);
  const prevTasks = state.tasks;
  setState({ tasks: state.tasks.filter((t) => !ids.includes(t.id)) });

  // Cancel notifications for all deleted timeline tasks
  for (const id of ids) {
    cancelHorizonTaskNotification(id).catch(console.error);
  }

  try {
    const { error } = await supabase
      .from("horizon_tasks")
      .delete()
      .in("id", ids);
    if (error) throw error;
    return ids.length;
  } catch (err) {
    console.error("[horizon] deleteTasksByMonthKey error", err);
    toast.error("Failed to delete timeline tasks");
    setState({ tasks: prevTasks });
    return 0;
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function sortTasks(a: HorizonTask, b: HorizonTask): number {
  if (a.taskTime < b.taskTime) return -1;
  if (a.taskTime > b.taskTime) return 1;
  return a.createdAt.localeCompare(b.createdAt);
}

export function formatDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatDisplayDate(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return date.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

export function format12Hour(time: string): string {
  const [hStr, mStr] = time.split(":");
  const h = parseInt(hStr, 10);
  const m = mStr ?? "00";
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m} ${ampm}`;
}

export const PRIORITY_CONFIG: Record<Priority, {
  label: string;
  color: string;
  dot: string;
  bg: string;
  border: string;
}> = {
  low: {
    label: "Low",
    color: "text-blue-300/60",
    dot: "bg-blue-400/50",
    bg: "bg-blue-500/[0.08]",
    border: "border-blue-400/[0.18]",
  },
  medium: {
    label: "Medium",
    color: "text-amber-300/70",
    dot: "bg-amber-400/60",
    bg: "bg-amber-500/[0.08]",
    border: "border-amber-400/[0.18]",
  },
  high: {
    label: "High",
    color: "text-red-300/70",
    dot: "bg-red-400/60",
    bg: "bg-red-500/[0.07]",
    border: "border-red-400/[0.15]",
  },
};
