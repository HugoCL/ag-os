declare const brand: unique symbol;

/** A string that only the kernel mints. The brand stops one kind of id from being passed as another. */
export type Id<Kind extends string> = string & { readonly [brand]: Kind };

export type OrgId = Id<"org">;
export type UserId = Id<"user">;
export type WorkspaceId = Id<"workspace">;
export type BundleId = Id<"bundle">;
export type AppId = Id<"app">;
export type ProcessId = Id<"process">;
export type ActionId = Id<"action">;
export type ResourceId = Id<"resource">;
export type GrantId = Id<"grant">;
