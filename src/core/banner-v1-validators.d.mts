type Validator = ((value: unknown) => boolean) & { errors?: { instancePath: string; message?: string }[] | null };
declare const validators: { manifest: Validator; dataset: Validator };
export default validators;
