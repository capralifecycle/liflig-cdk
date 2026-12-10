import * as constructs from "constructs"

export interface ServiceRepositoryReferenceProps {
  /**
   * The ID of the account that holds the repository.
   */
  account: string
  /**
   * The region of the repository.
   */
  region: string
  /**
   * The full name of the repository, including the `services/` prefix.
   */
  repositoryName: string
  /**
   * The tag of the image used from the repository.
   *
   * @default - the repository is referenced without an image
   */
  tag?: string
}

/**
 * Records in the construct tree that a stack references a service repository,
 * and which image it uses from it. It creates no resources.
 */
export class ServiceRepositoryReference extends constructs.Construct {
  public readonly account: string
  public readonly region: string
  public readonly repositoryName: string
  public readonly tag: string | undefined

  constructor(
    scope: constructs.Construct,
    id: string,
    props: ServiceRepositoryReferenceProps,
  ) {
    super(scope, id)
    this.account = props.account
    this.region = props.region
    this.repositoryName = props.repositoryName
    this.tag = props.tag
  }
}
