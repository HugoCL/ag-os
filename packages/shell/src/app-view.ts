/** A running list as the kernel sends it. `capacity` is how many items its template holds. */
export type Checklist = {
  title: string;
  items: { text: string; done: boolean }[];
  private?: true;
  capacity: number;
};

/** Whether the list offers Añadir. Its template decides, and a list that turns private keeps its template. */
export const canAdd = (view: Checklist) => view.items.length < view.capacity;
