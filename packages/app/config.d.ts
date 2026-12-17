export interface Config {
  appclaimPublisher?: {
    journey?: {
      /** Local journey UI only. Backend authorization and publication gates are independent.
       * @visibility frontend
       */
      enabled?: boolean;
    };
  };
}
