import { Field, InputType, Int } from '@nestjs/graphql';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** What the gateway sends to have a sign-in code emailed (WEB-20). */
@InputType()
export class LoginCodeEmailInput {
  @Field()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  sellerId: string;

  @Field()
  @Matches(/^\d{6}$/)
  code: string;

  @Field(() => Int)
  @IsInt()
  @Min(1)
  @Max(60)
  expiresInMinutes: number;

  /** es, en or fr, from the device signing in; else the seller's language. */
  @Field({ nullable: true })
  @IsOptional()
  @IsIn(['es', 'en', 'fr'])
  language?: string;
}
