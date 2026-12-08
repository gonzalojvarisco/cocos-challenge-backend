/** Read access to users. Only existence is needed: no personal data is read. */
export interface UserRepository {
  exists(userId: number): Promise<boolean>;
}
