declare module "diff3" {
  interface OkRegion {
    ok: string[];
  }

  interface ConflictRegion {
    conflict: {
      a: string[];
      aIndex: number;
      o: string[];
      oIndex: number;
      b: string[];
      bIndex: number;
    };
  }

  export type MergeRegion = OkRegion | ConflictRegion;

  /** Line-based three-way merge. `a` is ours, `o` the base, `b` theirs. */
  function diff3Merge(a: string[], o: string[], b: string[]): MergeRegion[];

  export default diff3Merge;
}
