import {
  getTsType,
  getDefineParam,
  getParamString,
  getSafeParamName,
  toPascalCase,
  getSchemaName,
} from "./utils.mjs";
import { ApiAST, Config, TypeAST } from "../types.mjs";
import {
  DEPRECATED_WARM_MESSAGE,
  getHooksFunctions,
  getHooksImports,
} from "./strings.mjs";
import { getJsdoc } from "../utilities/jsdoc.mjs";
import { isAscending, isMatchWholeWord } from "../utils.mjs";

const ALLOWED_PAGE_PARAM_NAMES = ["page", "pageno", "pagenumber", "offset"];

type HookContext = {
  config: Config;
  hasInfiniteQuery: boolean;
  hasSuspenseInfiniteQuery: boolean;
  hasMutationWithoutVariables: boolean;
};

function generateHook(
  apis: ApiAST[],
  types: TypeAST[],
  config: Config,
): string {
  try {
    const context: HookContext = {
      config,
      hasInfiniteQuery: !!config.useInfiniteQuery?.length,
      hasSuspenseInfiniteQuery: false,
      hasMutationWithoutVariables: false,
    };

    const sortedApis = apis.sort(({ serviceName }, { serviceName: other }) =>
      isAscending(serviceName, other),
    );

    const apisCode = sortedApis
      .map((api) => generateSingleHook(api, context))
      .join("\n");

    return buildFinalCode(apisCode, types, sortedApis, context);
  } catch (error) {
    console.error(error);
    return "";
  }
}

/** Generate code for a single hook */
function generateSingleHook(api: ApiAST, context: HookContext): string {
  const hookName = `use${toPascalCase(api.serviceName)}`;
  const isInfiniteQuery = shouldUseInfiniteQuery(api, hookName, context);
  const isQuery = isInfiniteQuery || shouldUseQuery(api, hookName, context);
  
  // Use suspense versions when createSuspenseHooks is enabled
  const useSuspense = !!context.config.createSuspenseHooks;
  const isSuspenseQuery = useSuspense && isQuery && !isInfiniteQuery;
  const isSuspenseInfiniteQuery = useSuspense && isInfiniteQuery;

  // Track if we have suspense infinite queries
  if (isSuspenseInfiniteQuery) {
    context.hasSuspenseInfiniteQuery = true;
  }

  const hookConfig = buildHookConfig(api, isQuery, isInfiniteQuery, isSuspenseQuery, isSuspenseInfiniteQuery, context);

  let code = generateHookJsDoc(api);
  code += generateHookSignature(hookName, isQuery, hookConfig);
  code += generateHookBody(api, hookName, isQuery, isInfiniteQuery, isSuspenseQuery, isSuspenseInfiniteQuery, hookConfig);

  if (isQuery) {
    code += generateInfoMethod(api, hookName, isInfiniteQuery || isSuspenseInfiniteQuery, hookConfig);
    code += generatePrefetchMethod(api, hookName, hookConfig);
  }

  return code;
}

/** Build configuration object for hook generation */
function buildHookConfig(
  api: ApiAST,
  isQuery: boolean,
  isInfiniteQuery: boolean,
  isSuspenseQuery: boolean,
  isSuspenseInfiniteQuery: boolean,
  context: HookContext,
) {
  const TData = api.responses
    ? getTsType(api.responses, context.config)
    : "any";
  const TQueryFnData = `SwaggerResponse<${TData}>`;
  const TError = "RequestError | Error";

  return {
    api,
    isQuery,
    isInfiniteQuery,
    isSuspenseQuery,
    isSuspenseInfiniteQuery,
    TData,
    TQueryFnData,
    TError,
    paramsString: buildParamsString(api, false),
    paramsStringOverride: buildParamsString(api, isInfiniteQuery || isSuspenseInfiniteQuery),
    queryKey: buildQueryKey(api),
    variables: buildVariables(api, context),
    params: buildHookParams(
      api,
      isQuery,
      isInfiniteQuery,
      isSuspenseQuery,
      isSuspenseInfiniteQuery,
      TData,
      TQueryFnData,
      TError,
      context,
    ),
  };
}

/** Check if hook should use infinite query */
function shouldUseInfiniteQuery(
  api: ApiAST,
  hookName: string,
  context: HookContext,
): boolean {
  return !!context.config.useInfiniteQuery?.find(
    (name) =>
      name.toLowerCase() === api.serviceName.toLowerCase() ||
      name.toLowerCase() === hookName.toLowerCase(),
  );
}

/** Check if hook should use query (not mutation) */
function shouldUseQuery(
  api: ApiAST,
  hookName: string,
  context: HookContext,
): boolean {
  if (api.method === "get") {
    return true;
  }

  return !!context.config.useQuery?.find(
    (name) =>
      name.toLowerCase() === api.serviceName.toLowerCase() ||
      name.toLowerCase() === hookName.toLowerCase(),
  );
}


/** Build params string for function calls */
function buildParamsString(
  api: ApiAST,
  usePageParam: boolean,
  isDestructuring = false,
): string {
  const parts: string[] = [];

  if (api.pathParams.length) {
    parts.push(
      api.pathParams
        .map(({ name }) => {
          const safeName = getSafeParamName(name);
          // Keep the property name when destructuring, rename only the binding
          return isDestructuring && safeName !== name
            ? `${name}: ${safeName}`
            : safeName;
        })
        .join(","),
    );
  }

  if (api.requestBody) {
    parts.push("requestBody");
  }

  if (api.queryParamsTypeName) {
    if (usePageParam) {
      parts.push("{ ..._param, ...queryParams }");
    } else {
      parts.push("queryParams");
    }
  }

  if (api.headerParams) {
    parts.push("headerParams");
  }

  return parts.join(", ");
}

/** Build query key array */
function buildQueryKey(api: ApiAST): string {
  const parts = [`${api.serviceName}.key`];

  if (api.pathParams.length) {
    parts.push(...api.pathParams.map(({ name }) => getSafeParamName(name)));
  }

  if (api.requestBody) {
    parts.push("requestBody");
  }

  if (api.queryParamsTypeName) {
    parts.push("queryParams");
  }

  if (api.headerParams) {
    parts.push("headerParams");
  }

  return `[${parts.join(", ")}]`;
}

/** Build TypeScript variables type string */
function buildVariables(
  api: ApiAST,
  context: HookContext,
  useSafeNames = false,
): string {
  const parts: string[] = [];

  // Path parameters (safe names when they become function parameters)
  api.pathParams.forEach(({ name, required, schema, description }) => {
    parts.push(
      getDefineParam(
        useSafeNames ? getSafeParamName(name) : name,
        required,
        schema,
        context.config,
        description,
      ),
    );
  });

  // Request body
  if (api.requestBody) {
    parts.push(
      getDefineParam("requestBody", true, api.requestBody, context.config),
    );
  }

  // Query parameters
  if (api.queryParamsTypeName) {
    parts.push(
      getParamString(
        "queryParams",
        !api.isQueryParamsNullable,
        api.queryParamsTypeName,
      ),
    );
  }

  // Header parameters
  if (api.headerParams) {
    parts.push(
      getParamString(
        "headerParams",
        !api.isHeaderParamsNullable,
        api.headerParams as string,
      ),
    );
  }

  return parts.join(", ");
}

/** Build hook parameters for function signature */
function buildHookParams(
  api: ApiAST,
  isQuery: boolean,
  isInfiniteQuery: boolean,
  isSuspenseQuery: boolean,
  isSuspenseInfiniteQuery: boolean,
  TData: string,
  TQueryFnData: string,
  TError: string,
  context: HookContext,
): string[] {
  const params: string[] = [];

  if (isQuery) {
    const variables = buildVariables(
      api,
      {
        config: {} as Config,
        hasInfiniteQuery: false,
        hasSuspenseInfiniteQuery: false,
        hasMutationWithoutVariables: false,
      },
      true,
    );
    if (variables.length > 0) {
      params.push(variables);
    }
  }

  // Options parameter
  let optionsType: string;
  if (isSuspenseInfiniteQuery) {
    optionsType = `UseSuspenseInfiniteQueryOptions<${TQueryFnData}, ${TError}>`;
  } else if (isInfiniteQuery) {
    optionsType = `UseInfiniteQueryOptions<${TQueryFnData}, ${TError}>`;
  } else if (isQuery) {
    // Will use the appropriate type based on createSuspenseHooks flag
    optionsType = `SwaggerTypescriptUseQueryOptions<${TData}>`;
  } else {
    const variables = buildVariables(api, {
      config: {} as Config,
      hasInfiniteQuery: false,
      hasSuspenseInfiniteQuery: false,
      hasMutationWithoutVariables: false,
    });
    if (variables?.length > 0) {
      optionsType = `SwaggerTypescriptUseMutationOptions<${TData}, {${variables}}, TExtra>`;
    } else {
      // Mark that we need the void mutation type
      context.hasMutationWithoutVariables = true;
      optionsType = `SwaggerTypescriptUseMutationOptionsVoid<${TData}, TExtra>`;
    }
  }
  params.push(`options?: ${optionsType}`);

  if (isQuery) {
    params.push("configOverride?: AxiosRequestConfig");
  }

  return params;
}

/** Generate JSDoc for hook */
function generateHookJsDoc(api: ApiAST): string {
  return getJsdoc({
    description: api.summary,
    deprecated: api.deprecated ? DEPRECATED_WARM_MESSAGE : undefined,
  });
}

/** Generate hook function signature */
function generateHookSignature(
  hookName: string,
  isQuery: boolean,
  config: any,
): string {
  const generic = isQuery ? "" : "<TExtra>";
  const params = config.params.join(", ");
  const returnType = generateReturnType(config);
  return `export const ${hookName} =${generic} (${params})${returnType} => {`;
}

/** Generate return type annotation for hook */
function generateReturnType(config: any): string {
  if (config.isSuspenseInfiniteQuery || config.isInfiniteQuery) {
    // Infinite queries return custom object with list, hasMore, total
    return "";
  }
  
  if (config.isSuspenseQuery) {
    // useSuspenseQuery returns UseSuspenseQueryResult
    return `: ReturnType<typeof useSuspenseQuery<${config.TQueryFnData}, ${config.TError}>>`;
  }
  
  if (config.isQuery) {
    // useQuery returns UseQueryResult
    return `: ReturnType<typeof useQuery<${config.TQueryFnData}, ${config.TError}>>`;
  }
  
  // Mutations don't need explicit return type
  return "";
}

/** Generate hook body */
function generateHookBody(
  api: ApiAST,
  hookName: string,
  isQuery: boolean,
  isInfiniteQuery: boolean,
  isSuspenseQuery: boolean,
  isSuspenseInfiniteQuery: boolean,
  config: any,
): string {
  if (isQuery) {
    return generateQueryHookBody(api, hookName, isInfiniteQuery, isSuspenseQuery, isSuspenseInfiniteQuery, config);
  }
  return generateMutationHookBody(api, config);
}

/** Generate query hook body */
function generateQueryHookBody(
  api: ApiAST,
  hookName: string,
  isInfiniteQuery: boolean,
  isSuspenseQuery: boolean,
  isSuspenseInfiniteQuery: boolean,
  config: any,
): string {
  let code = `
    const { key, fun } = ${hookName}.info(${
      config.paramsString ? `${config.paramsString}, ` : ""
    }configOverride);
  `;

  if (isSuspenseInfiniteQuery) {
    const pageParam = findPageParameter(api);
    code += `
      const {
        data: { pages } = {},
        data,
        ...rest
      } = useSuspenseInfiniteQuery({
        queryKey: key,
        queryFn: ({ pageParam }) => fun({ ${pageParam}: pageParam }),
        initialPageParam: 1,
        getNextPageParam: (_lastPage, allPages) => allPages.length + 1,
        ...(options as any),
      });

      const list = useMemo(() => paginationFlattenData(pages), [pages]);
      const total = getTotal(pages);
      const hasMore = useHasMore(pages, list, queryParams);
      
      return { ...rest, data, list, hasMore, total };
    `;
  } else if (isInfiniteQuery) {
    const pageParam = findPageParameter(api);
    code += `
      const {
        data: { pages } = {},
        data,
        ...rest
      } = useInfiniteQuery({
        queryKey: key,
        queryFn: ({ pageParam }) => fun({ ${pageParam}: pageParam }),
        initialPageParam: 1,
        getNextPageParam: (_lastPage, allPages) => allPages.length + 1,
        ...(options as any),
      });

      const list = useMemo(() => paginationFlattenData(pages), [pages]);
      const total = getTotal(pages);
      const hasMore = useHasMore(pages, list, queryParams);
      
      return { ...rest, data, list, hasMore, total };
    `;
  } else if (isSuspenseQuery) {
    code += `
      return useSuspenseQuery({
        queryKey: key,
        queryFn: fun,
        ...options
      });
    `;
  } else {
    code += `
      return useQuery({
        queryKey: key,
        queryFn: fun,
        ...options
      });
    `;
  }

  code += "};";
  return code;
}

/** Generate mutation hook body */
function generateMutationHookBody(api: ApiAST, config: any): string {
  const destructuring = buildParamsString(api, false, true);
  return `
    return useMutation({
      mutationFn: (_o) => {
        const { ${
          destructuring ? `${destructuring},` : ""
        }configOverride } = _o || {};
        return ${api.serviceName}(${
          config.paramsString ? `${config.paramsString},` : ""
        }configOverride);
      },
      ...options
    });
  };`;
}

/** Find page parameter name from query parameters */
function findPageParameter(api: ApiAST): string {
  const param = api.queryParameters?.find(({ name }) =>
    ALLOWED_PAGE_PARAM_NAMES.includes(name.toLowerCase()),
  );
  return param?.name || "page";
}

/** Generate info method for query hooks */
function generateInfoMethod(
  api: ApiAST,
  hookName: string,
  isInfiniteQuery: boolean,
  config: any,
): string {
  const infoParams = config.params
    .filter((p: string) => !p.startsWith("options?:"))
    .join(", ");

  const queryParamForPaging = isInfiniteQuery
    ? api.queryParamsTypeName
      ? getParamString("_param", true, api.queryParamsTypeName, undefined, true)
      : ""
    : "";

  return `
    ${hookName}.info = (${infoParams}) => {
      return {
        key: ${config.queryKey} as QueryKey,
        fun: (${queryParamForPaging}) => ${api.serviceName}(
          ${
            config.paramsStringOverride
              ? `${config.paramsStringOverride},
            `
              : ""
          }configOverride
        ),
      };
    };`;
}

/** Generate prefetch method for query hooks */
function generatePrefetchMethod(
  api: ApiAST,
  hookName: string,
  config: any,
): string {
  return `
    ${hookName}.prefetch = (
      client: QueryClient,
      ${config.params.join(", ")}
    ) => {
      const { key, fun } = ${hookName}.info(${
        config.paramsString ? `${config.paramsString},` : ""
      }configOverride);

      return client.getQueryData(key)
        ? Promise.resolve()
        : client.prefetchQuery({
            queryKey: key,
            queryFn: () => fun(),
            ...options
          });
    };`;
}

/** Build final code with imports and exports */
function buildFinalCode(
  apisCode: string,
  types: TypeAST[],
  apis: ApiAST[],
  context: HookContext,
): string {
  const useSuspense = !!context.config.createSuspenseHooks;
  
  // Determine if we have regular queries (non-infinite)
  const hasRegularQueries = apis.some(api => {
    const hookName = `use${toPascalCase(api.serviceName)}`;
    const isInfinite = shouldUseInfiniteQuery(api, hookName, context);
    const isQuery = shouldUseQuery(api, hookName, context);
    return isQuery && !isInfinite;
  });

  let code = getHooksImports({ 
    hasInfinity: context.hasInfiniteQuery && !useSuspense,
    hasSuspense: useSuspense && hasRegularQueries,
    hasSuspenseInfinity: context.hasSuspenseInfiniteQuery
  });

  // Add type imports
  code += buildTypeImports(types, apisCode);

  // Add service imports
  code += buildServiceImports(apis);

  // Add helper functions
  code += getHooksFunctions({ hasInfinity: context.hasInfiniteQuery || context.hasSuspenseInfiniteQuery });

  // Add type definitions
  code += `
    export type SwaggerTypescriptMutationDefaultParams<TExtra> = {_extraVariables?: TExtra, configOverride?: AxiosRequestConfig}
    type SwaggerTypescriptUseQueryOptions<TData> = Omit<${useSuspense ? 'UseSuspenseQueryOptions' : 'UseQueryOptions'}<SwaggerResponse<TData>, RequestError | Error>, "queryKey">;

    type SwaggerTypescriptUseMutationOptions<TData, TRequest, TExtra> = UseMutationOptions<
      SwaggerResponse<TData>,
      RequestError | Error,
      TRequest & SwaggerTypescriptMutationDefaultParams<TExtra>
    >;
  `;

  // Add SwaggerTypescriptUseMutationOptionsVoid only if needed
  if (context.hasMutationWithoutVariables) {
    code += `
    type SwaggerTypescriptUseMutationOptionsVoid<TData, TExtra> = UseMutationOptions<
      SwaggerResponse<TData>,
      RequestError | Error,
      SwaggerTypescriptMutationDefaultParams<TExtra> | void
    >;
  `;
  }

  // Add generated hooks
  code += apisCode;

  return code;
}

/** Build type imports from types used in APIs */
function buildTypeImports(types: TypeAST[], apisCode: string): string {
  const usedTypes = types
    .sort(({ name }, { name: other }) => isAscending(name, other))
    .filter(({ name }) => isMatchWholeWord(apisCode, getSchemaName(name)))
    .map(({ name }) => getSchemaName(name));

  if (usedTypes.length === 0) {
    return 'import type {} from "./types"\n';
  }

  return `import type { ${usedTypes.join(", ")} } from "./types"\n`;
}

/** Build service imports */
function buildServiceImports(apis: ApiAST[]): string {
  const services = apis.map(({ serviceName }) => serviceName);
  return `import { ${services.join(", ")} } from "./services"\n`;
}

export { generateHook };
